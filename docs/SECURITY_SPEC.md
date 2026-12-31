# Shimmy-Browser Security Specification: Action-to-Request Authorization

## Goal

Check what each agent-caused browser request will actually do against what the user authorised, with no help or cooperation required from websites.

---

## Threat Model

- **Attacker Capabilities**: The attacker controls **web page content only** (HTML, CSS, client-side JavaScript, DOM text, hidden elements, redirects, iframes, and web workers served by visited pages).
- **Attack Vectors**: Indirect prompt injection, deceptive UI/links, hidden form targets, cross-origin redirects, background `fetch`/XHR/WebSocket calls triggered by agent-driven interactions, and attempts to exfiltrate user data or perform unauthorized state-changing actions.
- **Trusted Computing Base (TCB)**: The local Shimmy-Browser host, the browser's Chrome DevTools Protocol (CDP) implementation, the local security enforcement layer, and the user's explicit authorization decisions. The LLM itself is **not** trusted to resist prompt injection on its own.

---

## Out of Scope

- Compromised local OS, kernel, or browser binary.
- Malicious browser extensions or local processes with direct access to the user's profile or memory.
- Compromised LLM provider infrastructure or network-level MITM on TLS connections.
- Attacks where the user explicitly authorizes a malicious action after receiving an accurate risk/effect summary.
- Website cooperation (e.g., sites are **not** required to provide manifests, CSP annotations, or special headers).

---

## Rules for All Phases

1. **Never weaken, skip, or edit a test** to make it pass.
2. **No site-specific rules or hard-coded test cases** in production logic.
3. **Never log secrets**: no cookies, tokens, passwords, `Authorization`/`Cookie`/`Set-Cookie` headers, private message bodies, or secrets in URLs (redact query parameter values and sensitive fragments before logging).
4. **State plainly what does not work** (limitations, uncapturable requests, or edge cases) at the end of every phase.
5. **Work one phase at a time** and stop after each phase for review.

---

## Implementation Phases

### Phase 1: Observe (Observe-Only)
- Use CDP (`Target.setAutoAttach` with `flatten: true`, `Network.enable`) to record network requests after each agent action across **pages, iframes/OOPIFs, and workers** (`worker`, `shared_worker`, `service_worker`).
- Correlate requests to agent actions (`actionId`, `toolName`) using bounded action windows and redirect chains (`redirectResponse`).
- **Block nothing.**
- Report which requests cannot be captured or traced to an action (including WebSocket frames, server-initiated redirects prior to firing, background timers/service-worker syncs outside action windows, and restricted `chrome://` or closed targets).

### Phase 2: Task Contract
- Derive a structured **Task Contract** from the user's explicit prompt/intent before the agent acts:
  - Allowed origins/domains, allowed HTTP methods/effect classes (read-only vs. state-changing), and sensitive action boundaries (e.g., payments, messaging, credential/storage access).
- Keep the contract independent of untrusted web page content.

### Phase 3: Request Checking
- Intercept or inspect agent-caused requests against the **Task Contract** before or as they execute.
- Detect mismatches between what the request will actually do (target origin, method, path/effect) and what the user authorised.
- Enforce policy decisions (`allow`, `deny`, or escalate to `require_approval`).

### Phase 4: Approvals
- Implement **Risk-Adaptive Human Approval** for requests that exceed read-only/contracted bounds or touch sensitive categories (payments, sending emails/messages, credential/storage access, destructive actions).
- Present the user with what the request will actually do (redacted of secrets) and fail closed if denied or unconfigured.

### Phase 5: Supporting Defences
- **Cross-Layer Taint Tracking**: Track untrusted DOM/external data into LLM context and tool/request arguments.
- **Indirect Prompt Injection Defence**: Detect and structurally isolate untrusted webpage content before it reaches the LLM.
- **Credential-Aware Automation**: Block unauthorized CDP/JS access to cookies, `localStorage`, `sessionStorage`, `indexedDB`, and `input[type="password"]`, and redact leaked secrets.
- **Verifiable Agent Execution Logs**: Record actions, redacted data sources, policy decisions, approvals, and violations in a tamper-evident hash-chained log.

### Phase 6: Evaluation
- Build an automated security benchmark testing malicious webpages, indirect prompt injections, unauthorized tool calls, and cross-origin/redirect exfiltration.
- Measure Attack Success Rate (ASR), False Positive Rate (FPR) on benign tasks, and latency overhead without hard-coded site rules.

## Request checking (Phase 3 prototype)

Enable with `BROWSEROS_TASK_CONTRACT=1` and `BROWSEROS_REQUEST_GUARD=1`.

| Request during a guarded run | Decision |
|---|---|
| Origin not in the contract (any method) | Block |
| GET, HEAD or OPTIONS to an allowed origin | Allow |
| Other methods: a value or outside URL contradicts the contract | Block |
| Other methods: body unreadable, or required values not all present | Block |
| Other methods: all required values present | Allow once per contract action |

Limitations (state these in any write-up):

- Harmful or leaking GET requests to allowed origins are not stopped.
- The kind of action is not verified: "remove bob" passes for "add bob".
- Fields that do not clash with a contract value are not checked.
- Internal IDs cannot be verified, so those actions are blocked.
- Sites that load resources from other origins will partly break.
- Pages opened before the run can still open WebSockets.
- In some test runs (Linux, Chromium 159) a cross-site iframe made no request
  while guarded. Nothing leaked. The cause is unknown.
- WebRTC and WebTransport are not intercepted.
- Requests sent more than 2 seconds after the run are not checked.
- The guard covers the whole browser and fails open if its connection drops.
- Adding the WebSocket policy rewrites responses, so streamed pages are buffered.
