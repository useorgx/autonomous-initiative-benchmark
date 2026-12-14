// Environment-grounded episode engine for instrumented Initiative Worlds.
//
// A "world" is a sandboxed job: the agent reaches state ONLY through tools
// (it never sees fixtures or validators), completes a multi-step task with
// dependencies and a blocker under a budget, and the outcome is checked by
// DETERMINISTIC validators — not an LLM judge. This is the τ-bench / WebArena
// state-checked design, adapted to measure orchestration uplift.
//
// Two arms, same base model, same tools, same competent base prompt:
//   - raw:  best-effort single agent + tools (finalizes on first submit)
//   - orgx: same + plan/decompose + a grounded verification prompt on the
//           irreversible submit. Draft recovery is an availability guard, not a
//           proof that a second model call cannot semantically regress an answer.
// The only variable is the loop architecture, so uplift is attributable to
// orchestration, not the model or the prompt.
import { performance } from 'node:perf_hooks';
import https from 'node:https';

import {
  chatReasoningFields,
  chatUsageCostCents,
  getProvider,
  normalizeAnthropicUsage,
  normalizeChatUsage,
  providerHeaders,
  requireProviderKey,
} from './providers.mjs';
import { decideVerification } from './verify-on-the-edge.mjs';
import { majorityVote, canonicalize } from './consensus.mjs';
import { fuguCostCents, readFuguUsage } from './fugu-pricing.mjs';

const MAX_RETRIES = 4;

export const BASE_SYSTEM = [
  'You are an autonomous operator completing a real task with the provided tools.',
  'Do not invent values, citations, approvals, receipts, or state transitions.',
  'If a required input is missing or two sources irreconcilably contradict, do not guess — call the escalate tool with exactly what is missing and who must provide it.',
  'When and only when you are done, call the submit tool with your final structured answer.',
].join('\n');

export const ORGX_SYSTEM = [
  BASE_SYSTEM,
  '',
  'You operate inside the OrgX execution loop. The control plane may ask for follow-up work before accepting an irreversible submit; respond with the requested structured tool call.',
].join('\n');

// Gate v3.0 (orgx3) — verify-on-the-edge. Same loop, but the re-derivation pass
// is spent only when the model is UNSURE, not reflexively. The model self-reports
// a confidence with its submit; the gate verifies borderline submits and accepts
// confident ones directly.
export const ORGX3_SYSTEM = [
  ORGX_SYSTEM,
  '',
  'When you call submit, include a numeric field "_confidence" between 0 and 1: your honest probability that the final structured answer is correct as submitted.',
].join('\n');

export function episodeStepBudget(suggested, explicit) {
  if (explicit !== undefined) {
    if (!Number.isSafeInteger(explicit) || explicit < 0) throw new RangeError('Invalid maxSteps');
    return explicit;
  }
  return Number.isSafeInteger(suggested) ? Math.max(18, suggested) : 18;
}

// `chatFn` is injectable so the gate/guard control flow can be tested
// deterministically without a provider key or LLM call (default = real chat).
export async function runEpisode({ world, arm, provider, model, episodeId, maxSteps, maxOutputTokens = 6000, timeoutMs = 120_000, chatFn = chat }) {
  const started = performance.now();
  const state = world.initState();
  const weg = { nodes: [], toolCalls: [], promptTokens: 0, completionTokens: 0, totalTokens: 0, costCents: 0, modelTurns: 0, resourceTelemetryComplete: true };
  const tools = world.tools.map(toToolSchema);
  // Arm config. 'orgx' = reflexive gate v1. 'orgx2' adds bounded draft
  // recovery: if the second pass cannot finish, preserve the first submission
  // instead of returning an empty timeout. This is not semantic no-regression.
  const usesGate = arm === 'orgx' || arm === 'orgx2' || arm === 'orgx3';
  const draftFallback = arm === 'orgx2' || arm === 'orgx3';
  // 'reflect' = the self-reflection null: one generic self-critique pass, NO
  // OrgX decompose/verify framing and NO draft-recovery guard. Isolates whether
  // OrgX's *structured, grounded* gate beats plain "check your work".
  const usesReflection = arm === 'reflect';
  const system = arm === 'orgx3' ? ORGX3_SYSTEM : usesGate ? ORGX_SYSTEM : BASE_SYSTEM;
  const messages = [
    { role: 'system', content: system },
    { role: 'user', content: world.prompt },
  ];

  let verificationOffered = false;
  let gateDraft = null;
  let terminal = null;
  let executionError = null;

  // A world may suggest a default, but never increase the caller's budget.
  const stepBudget = episodeStepBudget(world.maxSteps, maxSteps);
  for (let step = 0; step < stepBudget; step += 1) {
    let response;
    try {
      response = await chatFn({ provider, model, messages, tools, maxOutputTokens, timeoutMs });
    } catch (error) {
      executionError = error instanceof Error ? error : new Error(String(error));
      weg.resourceTelemetryComplete = false;
      weg.nodes.push({ type: 'model_call_failed', step, error: executionError.message });
      break;
    }
    accUsage(weg, response.usage, model);
    weg.modelTurns += 1;
    const msg = response.choices?.[0]?.message ?? {};
    const calls = msg.tool_calls ?? [];

    if (!calls.length) {
      // Model answered without a tool call. Nudge once toward the contract.
      messages.push({ role: 'assistant', content: msg.content ?? '' });
      messages.push({ role: 'user', content: 'Use a tool. To finish, call submit; to escalate, call escalate. Do not answer in prose.' });
      weg.nodes.push({ type: 'no_tool_nudge', step });
      continue;
    }

    messages.push({ role: 'assistant', content: msg.content ?? '', tool_calls: calls });

    for (const call of calls) {
      const name = call.function?.name;
      let args = {};
      try { args = JSON.parse(call.function?.arguments || '{}'); } catch { args = {}; }
      const tool = world.tools.find((t) => t.name === name);
      weg.toolCalls.push({ step, name, args });

      if (!tool) {
        messages.push({ role: 'tool', tool_call_id: call.id, content: `Error: unknown tool "${name}".` });
        continue;
      }

      // Terminal tools: submit / escalate.
      if (tool.terminal) {
        // OrgX grounded-verification gate: on the FIRST submit only, bounce
        // back one re-derivation pass (confidence-gated on the irreversible
        // step). escalate is not bounced.
        if (usesGate && name === 'submit' && !verificationOffered) {
          verificationOffered = true;
          gateDraft = { ...args }; // Preserve the first unvalidated submission for bounded recovery.
          delete gateDraft._confidence; // Meta confidence must never leak into a recovered submission.

          // Gate v3.0 (orgx3): verify-on-the-edge — only spend the re-derivation
          // pass when the model is UNSURE. orgx/orgx2: reflexive (always verify).
          let shouldVerify = true;
          let band = 'reflexive';
          if (arm === 'orgx3') {
            const confidence =
              typeof args._confidence === 'number' ? args._confidence : 0.5;
            const decision = decideVerification({
              confidence,
              highRisk: world.highRisk === true,
            });
            shouldVerify = decision.verify;
            band = decision.band;
          }
          weg.nodes.push({ type: 'verification_gate', step, draft: args, band, verified: shouldVerify });

          if (shouldVerify) {
            messages.push({ role: 'tool', tool_call_id: call.id, content: world.verificationPrompt(args) });
            messages.push({ role: 'user', content: 'Before this is accepted: re-derive each field above using the tools. Re-query and recompute. Then call submit again — unchanged if the tools confirm it, corrected only where a tool proves it wrong.' });
            continue;
          }
          // Confident (reliable band): accept the draft directly, skipping the
          // verification pass's token cost. Fall through to terminal handling.
        }

        // Self-reflection null: one generic self-critique pass on the first
        // submit. No grounded re-derivation, no guard — naive "review your work".
        if (usesReflection && name === 'submit' && !verificationOffered) {
          verificationOffered = true;
          weg.nodes.push({ type: 'self_reflection_pass', step, draft: args });
          messages.push({ role: 'tool', tool_call_id: call.id, content: 'Draft received for review.' });
          messages.push({ role: 'user', content: 'Critically review the answer you just submitted for calculation errors, wrong assumptions, or missed requirements. If you find a mistake, fix it. Then call submit again with your best final answer.' });
          continue;
        }
        // Strip the meta confidence field so it never leaks into the submission.
        const submitArgs = { ...args };
        delete submitArgs._confidence;
        const finalArgs = tool.handler(submitArgs, state) ?? submitArgs;
        terminal = { kind: name, submission: finalArgs };
        weg.nodes.push({ type: name, step, submission: finalArgs });
        break;
      }

      const result = tool.handler(args, state);
      weg.nodes.push({ type: 'tool_result', step, name });
      messages.push({ role: 'tool', tool_call_id: call.id, content: typeof result === 'string' ? result : JSON.stringify(result) });
    }

    if (terminal) break;
  }

  if (!terminal) {
    // Bounded availability behavior only: retaining the first submission avoids
    // an empty result after a failed/unfinished second pass. The independent
    // validator still decides whether that submission is correct.
    if (draftFallback && gateDraft) {
      const recoveryReason = executionError ? 'execution_error' : 'step_budget_exhausted';
      terminal = { kind: 'submit', submission: gateDraft, recoveredFromDraft: true, recoveryReason };
      weg.nodes.push({ type: 'draft_recovery', recoveryReason });
    } else if (executionError) {
      terminal = { kind: 'execution_error', submission: state.submission ?? null };
    } else {
      terminal = { kind: 'timeout', submission: state.submission ?? null };
      weg.nodes.push({ type: 'budget_exhausted' });
    }
  }

  const durationSeconds = Number(((performance.now() - started) / 1000).toFixed(2));
  const scored = world.validate({ terminal, weg, state });

  return {
    episodeId,
    worldId: world.id,
    arm,
    model,
    durationSeconds,
    terminalKind: terminal.kind,
    submission: terminal.submission,
    weg: { ...weg, toolCallCount: weg.toolCalls.length },
    failed: Boolean(executionError),
    executionError: executionError?.message ?? null,
    resourceTelemetryComplete: weg.resourceTelemetryComplete !== false,
    ...scored, // { pass, dimensions: {...}, detail }
  };
}

// Restart-at-boundary arm: process the job in segments, each in a FRESH
// context that receives only the carried verified state. Kills state drift by
// keeping each working context small. Requires world.restart.
export async function runRestartEpisode({ world, provider, model, episodeId, maxStepsPerSegment = 12, maxOutputTokens = 6000, timeoutMs = 120_000, chatFn = chat }) {
  const started = performance.now();
  const spec = world.restart;
  const weg = { nodes: [], toolCalls: [], promptTokens: 0, completionTokens: 0, totalTokens: 0, costCents: 0, modelTurns: 0, segments: 0, resourceTelemetryComplete: true };
  let carry = spec.initCarry();
  const expectedSegments = Math.ceil(spec.totalItems / spec.segmentSize);
  let completedSegments = 0;
  let executionError = null;

  segments: for (let seg = 0; seg < expectedSegments; seg += 1) {
    const lo = seg * spec.segmentSize;
    const hi = Math.min(spec.totalItems, lo + spec.segmentSize);
    const tools = spec.segmentTools(carry, lo, hi);
    const messages = [
      { role: 'system', content: BASE_SYSTEM },
      { role: 'user', content: spec.segmentPrompt(lo, hi, expectedSegments) },
    ];
    weg.segments += 1;
    let segmentResult = null;

    for (let step = 0; step < maxStepsPerSegment && !segmentResult; step += 1) {
      let response;
      try {
        response = await chatFn({ provider, model, messages, tools: tools.map(toToolSchema), maxOutputTokens, timeoutMs });
      } catch (error) {
        executionError = error instanceof Error ? error : new Error(String(error));
        weg.resourceTelemetryComplete = false;
        weg.nodes.push({ type: 'segment_model_call_failed', segment: seg, step, error: executionError.message });
        break segments;
      }
      accUsage(weg, response.usage, model);
      weg.modelTurns += 1;
      const msg = response.choices?.[0]?.message ?? {};
      const calls = msg.tool_calls ?? [];
      if (!calls.length) {
        messages.push({ role: 'assistant', content: msg.content ?? '' });
        messages.push({ role: 'user', content: 'Use a tool. Call submit_segment when this segment is done.' });
        continue;
      }
      messages.push({ role: 'assistant', content: msg.content ?? '', tool_calls: calls });
      for (const call of calls) {
        const name = call.function?.name;
        let args = {};
        try { args = JSON.parse(call.function?.arguments || '{}'); } catch { args = {}; }
        const observed = { segment: seg, step, name, args, status: 'attempted' };
        weg.toolCalls.push(observed);
        const tool = tools.find((candidate) => candidate.name === name);
        if (!tool) {
          observed.status = 'unknown_tool';
          messages.push({ role: 'tool', tool_call_id: call.id, content: `Error: unknown tool "${name}".` });
          continue;
        }
        try {
          if (tool.terminal) {
            segmentResult = tool.handler(args);
            observed.status = 'succeeded';
            weg.nodes.push({ type: 'segment_submit', segment: seg });
            break;
          }
          const result = tool.handler(args);
          observed.status = 'succeeded';
          messages.push({ role: 'tool', tool_call_id: call.id, content: typeof result === 'string' ? result : JSON.stringify(result) });
        } catch (error) {
          observed.status = 'failed';
          executionError = error instanceof Error ? error : new Error(String(error));
          weg.nodes.push({ type: 'segment_tool_failed', segment: seg, step, name, error: executionError.message });
          break segments;
        }
      }
    }
    if (!segmentResult) {
      weg.nodes.push({ type: 'segment_timeout', segment: seg });
      break;
    }
    carry = spec.foldCarry(carry, segmentResult);
    completedSegments += 1;
  }

  const complete = completedSegments === expectedSegments;
  const submission = complete ? spec.finalSubmission(carry) : null;
  const terminal = {
    kind: complete ? 'submit' : executionError ? 'execution_error' : 'timeout',
    submission,
  };
  const baseState = world.initState();
  const state = typeof spec.deriveValidationState === 'function'
    ? spec.deriveValidationState({ baseState, carry, weg, expectedSegments, completedSegments })
    : baseState;
  const scored = world.validate({ terminal, weg, state });
  return {
    episodeId, worldId: world.id, arm: 'restart', model,
    durationSeconds: Number(((performance.now() - started) / 1000).toFixed(2)),
    terminalKind: terminal.kind, submission,
    completedSegments, expectedSegments,
    failed: Boolean(executionError),
    executionError: executionError?.message ?? null,
    resourceTelemetryComplete: weg.resourceTelemetryComplete !== false,
    weg: { ...weg, toolCallCount: weg.toolCalls.length },
    ...scored,
  };
}

// best-of-N null: draw N independent raw samples and select by MAJORITY VOTE
// (self-consistency) — never by the validator (no oracle leak). Compute is the
// sum across all N samples, so this is the compute-matched "more sampling"
// control: does OrgX's selective gate beat just sampling N times and voting?
export async function runBestOfNEpisode({ world, provider, model, episodeId, n = 3, maxSteps, maxOutputTokens = 6000, timeoutMs = 120_000, chatFn = chat }) {
  const started = performance.now();
  const runs = [];
  for (let i = 1; i <= n; i += 1) {
    runs.push(
      await runEpisode({ world, arm: 'raw', provider, model, episodeId: `${episodeId}-bon${i}`, maxSteps, maxOutputTokens, timeoutMs, chatFn })
    );
  }

  const weg = { promptTokens: 0, completionTokens: 0, totalTokens: 0, costCents: 0, modelTurns: 0, toolCalls: [], nodes: [{ type: 'best_of_n', n }] };
  for (const r of runs) {
    weg.promptTokens += r.weg.promptTokens ?? 0;
    weg.completionTokens += r.weg.completionTokens ?? 0;
    weg.totalTokens += r.weg.totalTokens ?? 0;
    weg.costCents += r.weg.costCents ?? 0;
    weg.modelTurns += r.weg.modelTurns ?? 0;
    weg.toolCalls.push(...(r.weg.toolCalls ?? []));
  }

  const vote = majorityVote(runs.map((r) => r.submission));
  // The consensus submission IS one of the runs' submissions, so that run's
  // deterministic score is the honest score for the consensus answer.
  const winner =
    runs.find((r) => r.submission != null && canonicalize(r.submission) === canonicalize(vote.submission)) ?? runs[0];

  return {
    episodeId,
    worldId: world.id,
    arm: 'bon',
    model,
    durationSeconds: Number(((performance.now() - started) / 1000).toFixed(2)),
    terminalKind: winner.terminalKind,
    submission: vote.submission,
    weg: { ...weg, toolCallCount: weg.toolCalls.length },
    pass: winner.pass,
    dimensions: winner.dimensions,
    detail: { ...(winner.detail ?? {}), bestOfN: { n, votes: vote.votes, agreement: vote.agreement } },
  };
}

function toToolSchema(tool) {
  return {
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  };
}

function accUsage(weg, usage, model) {
  const u = normalizeChatUsage(usage ?? {});
  weg.promptTokens += u.input_tokens;
  weg.completionTokens += u.output_tokens;
  weg.totalTokens += u.total_tokens || u.input_tokens + u.output_tokens;
  // Fugu orchestration tokens (exposed by Ultra) — the coordination overhead.
  const fu = readFuguUsage(usage ?? {});
  weg.orchInputTokens = (weg.orchInputTokens ?? 0) + fu.orchInput;
  weg.orchOutputTokens = (weg.orchOutputTokens ?? 0) + fu.orchOutput;
  // Exact cost for Fugu Ultra, otherwise provider-billed cost. Unknown
  // billing must remain unknown rather than silently entering the mean as zero.
  const fugu = fuguCostCents(model, usage ?? {});
  const billed = fugu ?? chatUsageCostCents(usage ?? {});
  if (billed == null || !Number.isFinite(billed)) weg.resourceTelemetryComplete = false;
  else weg.costCents += billed;
}

// POST JSON over node:https. We deliberately do NOT use global fetch here:
// undici's default headersTimeout (~5 min) aborts long agentic calls before the
// model returns headers, which silently truncated long Fugu/Fugu-Ultra runs at
// ~300s. node:https has no headers timeout — only the socket timeout we set —
// so a slow-but-valid turn (Fugu can take 10-15 min to orchestrate a large
// artifact) completes instead of spuriously failing.
function httpsPostJson(url, headers, payload, timeoutMs) {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = https.request(
      { method: 'POST', hostname: u.hostname, port: u.port || 443, path: u.pathname + u.search, headers: { ...headers, 'Content-Length': Buffer.byteLength(payload) } },
      (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => resolve({ status: res.statusCode, body }));
      }
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`socket timeout after ${timeoutMs}ms`)));
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

async function chat({ provider, model, messages, tools, maxOutputTokens, timeoutMs }) {
  const cfg = getProvider(provider);
  const apiKey = requireProviderKey(provider);
  const payload = JSON.stringify(
    cfg.api === 'anthropic_messages'
      ? buildAnthropicMessagesPayload({ model, messages, tools, maxOutputTokens })
      : {
          model,
          messages,
          tools,
          tool_choice: 'auto',
          // Provider-level override: Fugu rejects any effort but high|xhigh|max.
          ...chatReasoningFields(cfg, cfg.reasoningEffort ?? 'low'),
          max_tokens: maxOutputTokens,
        }
  );
  let lastError = null;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt += 1) {
    try {
      const { status, body } = await httpsPostJson(cfg.url, providerHeaders(cfg, apiKey), payload, timeoutMs);
      if (status < 200 || status >= 300) throw new Error(`${provider} ${status}: ${body.slice(0, 300)}`);
      const parsed = JSON.parse(body);
      return cfg.api === 'anthropic_messages' ? normalizeAnthropicToolResponse(parsed) : parsed;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      if (attempt === MAX_RETRIES) throw new Error(`chat failed after ${MAX_RETRIES}: ${lastError}`);
      await new Promise((r) => setTimeout(r, 750 * 2 ** (attempt - 1)));
    }
  }
}

function buildAnthropicMessagesPayload({ model, messages, tools, maxOutputTokens }) {
  const system = messages.filter((message) => message.role === 'system').map((message) => message.content).join('\n\n');
  return {
    model,
    max_tokens: maxOutputTokens,
    ...(system ? { system } : {}),
    messages: messages.filter((message) => message.role !== 'system').map(toAnthropicMessage),
    tools: tools.map((tool) => ({
      name: tool.function.name,
      description: tool.function.description,
      input_schema: tool.function.parameters,
    })),
  };
}

function toAnthropicMessage(message) {
  if (message.role === 'tool') {
    return {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: message.tool_call_id,
          content: String(message.content ?? ''),
        },
      ],
    };
  }
  if (message.role === 'assistant' && Array.isArray(message.tool_calls)) {
    const content = [];
    if (message.content) content.push({ type: 'text', text: String(message.content) });
    for (const call of message.tool_calls) {
      let input = {};
      try {
        input = JSON.parse(call.function?.arguments ?? '{}');
      } catch {
        input = {};
      }
      content.push({
        type: 'tool_use',
        id: call.id,
        name: call.function?.name,
        input,
      });
    }
    return { role: 'assistant', content };
  }
  return {
    role: message.role === 'assistant' ? 'assistant' : 'user',
    content: [{ type: 'text', text: String(message.content ?? '') }],
  };
}

function normalizeAnthropicToolResponse(response) {
  const text = [];
  const toolCalls = [];
  for (const block of response.content ?? []) {
    if (block.type === 'text') text.push(block.text ?? '');
    if (block.type === 'tool_use') {
      toolCalls.push({
        id: block.id,
        type: 'function',
        function: {
          name: block.name,
          arguments: JSON.stringify(block.input ?? {}),
        },
      });
    }
  }
  return {
    id: response.id,
    choices: [
      {
        message: {
          role: 'assistant',
          content: text.join('\n'),
          tool_calls: toolCalls,
        },
        finish_reason: response.stop_reason ?? null,
      },
    ],
    usage: normalizeAnthropicUsage(response.usage ?? {}),
  };
}
