/**
 * Automated Verification v876:
 * 1. OpenRouter :free model fixes in Z21 Claude Code bridge (claude-code-runner.js)
 *    - Missing API key -> 401 OPENROUTER_KEY_MISSING
 *    - Auxiliary claude.exe meta-calls (isNewTopic / <filepaths>) answered in 0ms without upstream hit
 *    - :free max_tokens cap <= 4096, $schema stripping, provider.allow_fallbacks = true
 *    - 404 "No endpoints found that support tool use" -> automatic tool-less <tool_call> XML bridge
 *    - 429 & HTTP-200 mid-stream error -> automatic rotation across OPENROUTER_FREE_FALLBACK_POOL
 * 2. Real Claude Code CLI CWD change & Working Directory Picker API + Headless Chrome UI test
 *    - /api/z21/workdir/list & /api/z21/workdir/select (blocking C:\ and C:\Windows)
 *    - Chrome clicks #btnZ21PickWorkDir, selects temp folder, verifies Mode Z21, prompt projectCwd & reload persistence
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');

const runner = require('./src/z21/claude-code-runner');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      srv.close((closeErr) => {
        if (closeErr) return reject(closeErr);
        resolve(port);
      });
    });
  });
}

function httpRequestJson(port, method, reqPath, bodyObj = null) {
  return new Promise((resolve, reject) => {
    const payload = bodyObj ? JSON.stringify(bodyObj) : '';
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers: {
        Host: `127.0.0.1:${port}`,
        ...(bodyObj ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {})
      }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try {
          parsed = JSON.parse(raw);
        } catch (parseErr) {
          console.warn('[verify_v876] JSON parse notice:', parseErr.message);
        }
        resolve({ status: res.statusCode, headers: res.headers, raw, json: parsed });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function parseAnthropicSseEvents(rawSse) {
  const frames = String(rawSse || '').split(/\r?\n\r?\n/).filter(Boolean);
  const events = [];
  for (const frame of frames) {
    const lines = frame.split(/\r?\n/);
    let eventName = 'message';
    const dataLines = [];
    for (const ln of lines) {
      if (ln.startsWith('event:')) eventName = ln.slice(6).trim();
      else if (ln.startsWith('data:')) dataLines.push(ln.slice(5).trim());
    }
    if (dataLines.length === 0) continue;
    try {
      events.push({ event: eventName, data: JSON.parse(dataLines.join('\n')) });
    } catch (parseErr) {
      console.warn('[verify_v876] SSE frame skip notice:', parseErr.message);
    }
  }
  return events;
}

async function runOpenRouterFreeBridgeTests() {
  console.log('\n[Test 1] Running OpenRouter :free Bridge Resilience Tests...');
  const recordedRequests = [];
  let mockMode = 'tool_reject_then_xml';

  const mockOrServer = http.createServer(async (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    await new Promise((resolve) => req.on('end', resolve));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    recordedRequests.push(body);

    if (mockMode === 'tool_reject_then_xml') {
      if (Array.isArray(body.tools) && body.tools.length > 0) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          error: { message: 'No endpoints found that support tool use', code: 404 }
        }));
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning: 'Memeriksa direktori...' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Sebentar <tool_call>{"name":"Bash","arguments":{"command":"echo OK"}}</tool_call>' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Selesai mengecek.' } }], usage: { prompt_tokens: 45, completion_tokens: 18 } })}\n\n`);
      res.write('data: [DONE]\n\n');
      return res.end();
    }

    if (mockMode === '429_and_sse200_error_then_failover') {
      if (body.model === 'deepseek/deepseek-r1:free') {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'Rate limit exceeded: free-models-per-min', code: 429 } }));
      }
      if (body.model === 'openrouter/free') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ error: { message: 'Provider returned error mid-handshake', code: 502 } })}\n\n`);
        return res.end();
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `OK_FROM_${body.model}` } }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      return res.end();
    }

    res.writeHead(500, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: { message: 'Unexpected mock mode' } }));
  });

  await new Promise((resolve) => mockOrServer.listen(0, '127.0.0.1', resolve));
  const mockOrPort = mockOrServer.address().port;

  let bridgeServer = null;
  const tokenNoKey = `tok_nokey_${crypto.randomBytes(4).toString('hex')}`;
  const tokenMain = `tok_main_${crypto.randomBytes(4).toString('hex')}`;

  try {
    runner._activeBridgeRuns.set(tokenNoKey, {
      token: tokenNoKey,
      provider: 'openrouter',
      model: 'openrouter/free',
      openRouterKey: '',
      openRouterBaseUrl: `http://127.0.0.1:${mockOrPort}/api/v1/chat/completions`,
      effort: 'low'
    });
    runner._activeBridgeRuns.set(tokenMain, {
      token: tokenMain,
      provider: 'openrouter',
      model: 'deepseek/deepseek-r1:free',
      openRouterKey: 'sk-or-v1-test-key',
      openRouterBaseUrl: `http://127.0.0.1:${mockOrPort}/api/v1/chat/completions`,
      effort: 'medium'
    });

    bridgeServer = http.createServer((req, res) => {
      const urlObj = new URL(req.url, 'http://127.0.0.1');
      return runner.handleClaudeAnthropicBridgeRequest(req, res, urlObj.pathname);
    });
    await new Promise((resolve) => bridgeServer.listen(0, '127.0.0.1', resolve));
    const bridgePort = bridgeServer.address().port;

    // 1a. Missing key -> clear 401
    const resNoKey = await httpRequestJson(bridgePort, 'POST', `/api/z21/claude-bridge/${tokenNoKey}/v1/messages`, {
      model: 'claude-sonnet-4-6',
      messages: [{ role: 'user', content: 'halo' }]
    });
    assert.strictEqual(resNoKey.status, 401, 'Missing OpenRouter key must return 401');
    assert.ok(resNoKey.raw.includes('OPENROUTER_KEY_MISSING'), '401 must explain OpenRouter free key requirement');

    // 1b. Auxiliary claude.exe meta-calls (isNewTopic & <filepaths>) bypass upstream in 0ms
    const reqCountBeforeMeta = recordedRequests.length;
    const resTopic = await httpRequestJson(bridgePort, 'POST', `/api/z21/claude-bridge/${tokenMain}/v1/messages`, {
      model: 'claude-haiku-4-5-20251001',
      stream: false,
      max_tokens: 128,
      system: 'Analyze if this message indicates a new conversation topic. Return JSON with isNewTopic and title.',
      messages: [{ role: 'user', content: 'halo' }]
    });
    assert.strictEqual(resTopic.status, 200);
    assert.ok(resTopic.json?.content?.[0]?.text?.includes('isNewTopic'));

    const resFilepaths = await httpRequestJson(bridgePort, 'POST', `/api/z21/claude-bridge/${tokenMain}/v1/messages`, {
      model: 'claude-haiku-4-5-20251001',
      stream: false,
      max_tokens: 128,
      system: 'Extract any file paths referenced in the command output inside <filepaths> tags.',
      messages: [{ role: 'user', content: 'ls -la' }]
    });
    assert.strictEqual(resFilepaths.status, 200);
    assert.ok(resFilepaths.json?.content?.[0]?.text?.includes('<filepaths>'));
    assert.strictEqual(recordedRequests.length, reqCountBeforeMeta, 'Auxiliary meta-calls must NOT hit upstream OpenRouter');

    // 1c. Schema sanitization, max_tokens <= 4096 cap, and 404 tool-rejection -> XML tool_call bridge
    mockMode = 'tool_reject_then_xml';
    recordedRequests.length = 0;
    const resXml = await httpRequestJson(bridgePort, 'POST', `/api/z21/claude-bridge/${tokenMain}/v1/messages`, {
      model: 'claude-sonnet-4-6',
      stream: true,
      max_tokens: 32000,
      tools: [{
        name: 'Bash',
        description: 'Run bash command',
        input_schema: {
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          type: 'object',
          properties: { command: { type: 'string' } },
          required: ['command']
        }
      }],
      messages: [
        { role: 'user', content: 'cek folder' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_prev1', name: 'Read', input: { file_path: 'a.txt' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_prev1', content: 'isi a' }] }
      ]
    });
    assert.strictEqual(resXml.status, 200, `Expected 200 SSE response, got ${resXml.status}: ${resXml.raw}`);
    assert.strictEqual(recordedRequests.length, 2, 'Should try native tools once then retry without tools');
    const firstAttempt = recordedRequests[0];
    assert.ok(firstAttempt.max_tokens <= 4096, `:free max_tokens must be capped <= 4096 (got ${firstAttempt.max_tokens})`);
    assert.strictEqual(firstAttempt.provider?.allow_fallbacks, true, 'allow_fallbacks must be enabled');
    assert.strictEqual('$schema' in (firstAttempt.tools?.[0]?.function?.parameters || {}), false, '$schema must be stripped from tool schema');

    const secondAttempt = recordedRequests[1];
    assert.strictEqual(Boolean(secondAttempt.tools), false, 'Fallback attempt must omit native tools');
    assert.strictEqual(secondAttempt.messages.some(m => m.role === 'tool'), false, 'Tool-less fallback must convert role:tool messages');

    const sseEvents = parseAnthropicSseEvents(resXml.raw);
    const thinkingTexts = sseEvents
      .filter(e => e.event === 'content_block_delta' && e.data?.delta?.type === 'thinking_delta')
      .map(e => e.data.delta.thinking)
      .join('');
    const plainTexts = sseEvents
      .filter(e => e.event === 'content_block_delta' && e.data?.delta?.type === 'text_delta')
      .map(e => e.data.delta.text)
      .join('');
    const toolStarts = sseEvents.filter(e => e.event === 'content_block_start' && e.data?.content_block?.type === 'tool_use');
    const toolJsons = sseEvents.filter(e => e.event === 'content_block_delta' && e.data?.delta?.type === 'input_json_delta');

    assert.ok(thinkingTexts.includes('Memeriksa direktori'), 'Thinking delta must pass through');
    assert.strictEqual(plainTexts.includes('<tool_call>'), false, 'Raw <tool_call> XML must NOT leak into text_delta');
    assert.ok(plainTexts.includes('Sebentar') && plainTexts.includes('Selesai mengecek'), 'Surrounding assistant text must remain');
    assert.strictEqual(toolStarts.length, 1, 'Inline <tool_call> must emit 1 Anthropic tool_use block');
    assert.strictEqual(toolStarts[0].data.content_block.name, 'Bash');
    assert.deepStrictEqual(JSON.parse(toolJsons[0].data.delta.partial_json), { command: 'echo OK' });

    // 1d. 429 & HTTP-200 pre-header error -> rotate across OPENROUTER_FREE_FALLBACK_POOL
    mockMode = '429_and_sse200_error_then_failover';
    recordedRequests.length = 0;
    const resRotate = await httpRequestJson(bridgePort, 'POST', `/api/z21/claude-bridge/${tokenMain}/v1/messages`, {
      model: 'claude-sonnet-4-6',
      stream: true,
      max_tokens: 4096,
      messages: [{ role: 'user', content: 'tes rotasi' }]
    });
    assert.strictEqual(resRotate.status, 200, `Rotation should succeed with 200, got ${resRotate.status}: ${resRotate.raw}`);
    assert.strictEqual(recordedRequests.length, 3, 'Should rotate from primary (429) -> openrouter/free (SSE 200 error) -> qwen/qwen3-coder:free (OK)');
    const rotText = parseAnthropicSseEvents(resRotate.raw)
      .filter(e => e.event === 'content_block_delta' && e.data?.delta?.type === 'text_delta')
      .map(e => e.data.delta.text)
      .join('');
    assert.ok(rotText.includes('OK_FROM_qwen/qwen3-coder:free'), `Expected rotated model reply, got: ${rotText}`);

    console.log('[Test 1] PASSED: OpenRouter :free fixes (key check, meta bypass, max_tokens cap, $schema strip, XML tool bridge, 429 + SSE-200 rotation).');
  } finally {
    runner._activeBridgeRuns.delete(tokenNoKey);
    runner._activeBridgeRuns.delete(tokenMain);
    if (bridgeServer) {
      await new Promise((resolve) => bridgeServer.close(() => resolve()));
    }
    await new Promise((resolve) => mockOrServer.close(() => resolve()));
  }
}

async function waitForHttpReady(port, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await httpRequestJson(port, 'GET', '/api/z21/workdir/list');
      if (res.status === 200 && res.json && res.json.success) return true;
    } catch (pollErr) {
      console.warn('[verify_v876] waiting for test server:', pollErr.message);
    }
    await new Promise(r => setTimeout(r, 250));
  }
  throw new Error(`Test server on port ${port} did not become ready within ${timeoutMs}ms`);
}

function findChromeBinary() {
  const candidates = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe')
  ];
  return candidates.find(p => p && fs.existsSync(p)) || '';
}

async function runWorkDirApiAndChromeUiTests() {
  console.log('\n[Test 2] Running Working Directory Picker API + Headless Chrome UI + Mode Z21 Tests...');
  const testPort = await getFreePort();
  const cdpPort = await getFreePort();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zoz_v876_'));
  const tempDataDir = path.join(tmpRoot, 'data');
  const tempWorkDir = path.join(tmpRoot, 'proj_v876_test');
  const chromeProfileDir = path.join(tmpRoot, 'chrome_prof');
  fs.mkdirSync(tempDataDir, { recursive: true });
  fs.mkdirSync(tempWorkDir, { recursive: true });
  fs.mkdirSync(chromeProfileDir, { recursive: true });
  fs.writeFileSync(path.join(tempWorkDir, 'workdir_marker.txt'), 'MARKER_V876_OK\n', 'utf8');

  let serverProc = null;
  let chromeProc = null;
  let ws = null;

  try {
    serverProc = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
      cwd: __dirname,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        PORT: String(testPort),
        ZOZ_DATA_DIR: tempDataDir,
        ZOZ_AUTO_TUNNEL_SYNC: '0'
      }
    });
    await waitForHttpReady(testPort, 18000);

    // 2a. API list + validation checks
    const listRoot = await httpRequestJson(testPort, 'GET', `/api/z21/workdir/list?path=${encodeURIComponent(tmpRoot)}`);
    assert.strictEqual(listRoot.status, 200);
    assert.strictEqual(listRoot.json.success, true);
    assert.ok(listRoot.json.directories.some(d => d.name === 'proj_v876_test'), 'List must include temp folder');

    const badDrive = await httpRequestJson(testPort, 'POST', '/api/z21/workdir/select', { path: 'C:\\' });
    assert.strictEqual(badDrive.status, 400, 'Selecting bare drive C:\\ must be rejected');

    const badWin = await httpRequestJson(testPort, 'POST', '/api/z21/workdir/select', { path: 'C:\\Windows' });
    assert.strictEqual(badWin.status, 400, 'Selecting C:\\Windows must be rejected');

    const subSelect = await httpRequestJson(testPort, 'POST', '/api/z21/workdir/select', {
      path: tempWorkDir,
      createSubfolder: 'nested_work'
    });
    assert.strictEqual(subSelect.status, 200, `Creating subfolder should succeed: ${subSelect.raw}`);
    assert.strictEqual(fs.existsSync(path.join(tempWorkDir, 'nested_work')), true);

    // 2b. Headless Chrome UI + reload + Mode Z21 projectCwd verification
    const chromeBin = findChromeBinary();
    assert.ok(chromeBin, 'Chrome or Edge binary must exist on host for UI test');
    chromeProc = spawn(chromeBin, [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${chromeProfileDir}`,
      `http://127.0.0.1:${testPort}/`
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });

    let wsUrl = '';
    const waitStart = Date.now();
    while (Date.now() - waitStart < 12000) {
      try {
        const res = await httpRequestJson(cdpPort, 'GET', '/json/list');
        if (res.status === 200 && Array.isArray(res.json)) {
          const pageTarget = res.json.find(t => t.type === 'page' && t.webSocketDebuggerUrl);
          if (pageTarget) {
            wsUrl = pageTarget.webSocketDebuggerUrl;
            break;
          }
        }
      } catch (cdpErr) {
        console.warn('[verify_v876] waiting for Chrome CDP:', cdpErr.message);
      }
      await new Promise(r => setTimeout(r, 200));
    }
    assert.ok(wsUrl, 'Failed to obtain Chrome DevTools WebSocket URL');

    ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });

    let cdpId = 0;
    const pendingCdp = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data || '{}'));
      if (msg.id && pendingCdp.has(msg.id)) {
        const { resolve, reject } = pendingCdp.get(msg.id);
        pendingCdp.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || 'CDP error'));
        else resolve(msg.result);
      }
    });
    const cdpCall = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++cdpId;
      pendingCdp.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
    const evalJs = async (expression) => {
      const res = await cdpCall('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (res.exceptionDetails) {
        throw new Error(res.exceptionDetails.text || JSON.stringify(res.exceptionDetails));
      }
      return res.result ? res.result.value : undefined;
    };

    await cdpCall('Page.enable');
    await cdpCall('Runtime.enable');

    // Wait for #btnZ21PickWorkDir and app ready
    let ready = false;
    for (let i = 0; i < 40; i++) {
      const hasFn = await evalJs('Boolean(document.readyState === "complete" && document.getElementById("btnZ21PickWorkDir") && document.getElementById("modalZ21WorkDirPicker"))');
      if (hasFn) { ready = true; break; }
      await new Promise(r => setTimeout(r, 250));
    }
    assert.strictEqual(ready, true, 'ZOZ Router composer button #btnZ21PickWorkDir must be mounted');

    // Click #btnZ21PickWorkDir (poll briefly in case defer app.js just finished binding handlers)
    let modalShown = false;
    for (let i = 0; i < 10; i++) {
      await evalJs('document.getElementById("btnZ21PickWorkDir").click()');
      await new Promise(r => setTimeout(r, 250));
      modalShown = await evalJs('document.getElementById("modalZ21WorkDirPicker").classList.contains("show")');
      if (modalShown) break;
    }
    assert.strictEqual(modalShown, true, 'Modal #modalZ21WorkDirPicker must open after clicking #btnZ21PickWorkDir');

    // Fill custom tempWorkDir in #inputZ21WorkDirPath and click #btnZ21ApplyWorkDir
    await evalJs(`(() => {
      const inp = document.getElementById('inputZ21WorkDirPath');
      inp.value = ${JSON.stringify(tempWorkDir)};
      document.getElementById('btnZ21ApplyWorkDir').click();
    })()`);

    let appliedLabel = '';
    for (let i = 0; i < 30; i++) {
      await new Promise(r => setTimeout(r, 200));
      const stillOpen = await evalJs('document.getElementById("modalZ21WorkDirPicker").classList.contains("show")');
      appliedLabel = await evalJs('document.getElementById("z21WorkDirBtnLabel").textContent');
      if (!stillOpen && appliedLabel === 'proj_v876_test') break;
    }
    assert.strictEqual(appliedLabel, 'proj_v876_test', `Button label should show proj_v876_test, got: ${appliedLabel}`);

    const activePlan = await evalJs('document.getElementById("composerPlanStage").dataset.activePlan');
    assert.strictEqual(activePlan, 'z21', 'Mode Z21 should auto-activate when choosing working directory');

    // Intercept fetch('/api/z21/claude-code/stream') in browser to verify exact projectCwd & OpenRouter key forwarded
    await evalJs(`(() => {
      window.__capturedCcReq = null;
      const origFetch = window.fetch;
      window.fetch = async (url, init) => {
        if (String(url).includes('/api/z21/claude-code/stream')) {
          window.__capturedCcReq = JSON.parse(init.body || '{}');
          const sseText = 'event: cc_init\\ndata: {"sessionUuid":"11111111-1111-4111-8111-111111111111","claudeVersion":"2.1.332","tools":["Read"]}\\n\\nevent: cc_text_delta\\ndata: {"delta":"WORKDIR_VERIFIED","round":1}\\n\\nevent: cc_done\\ndata: {"ok":true,"code":0}\\n\\n';
          return new Response(sseText, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
        }
        return origFetch(url, init);
      };
      const promptEl = document.getElementById('promptInput');
      promptEl.value = 'cek isi direktori ini';
      promptEl.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('sendPromptBtn').click();
    })()`);

    let capturedReq = null;
    for (let i = 0; i < 30; i++) {
      await new Promise(r => setTimeout(r, 200));
      capturedReq = await evalJs('window.__capturedCcReq');
      if (capturedReq) break;
    }
    assert.ok(capturedReq, 'Sending Z21 prompt must call /api/z21/claude-code/stream');
    assert.strictEqual(
      capturedReq.projectCwd.toLowerCase(),
      fs.realpathSync(tempWorkDir).toLowerCase(),
      `projectCwd must match chosen folder (${tempWorkDir}), got ${capturedReq.projectCwd}`
    );

    // Reload page and confirm selected folder label persists
    await cdpCall('Page.reload', { ignoreCache: true });
    let persistedLabel = '';
    for (let i = 0; i < 30; i++) {
      await new Promise(r => setTimeout(r, 250));
      persistedLabel = await evalJs('document.getElementById("z21WorkDirBtnLabel")?.textContent || ""');
      if (persistedLabel === 'proj_v876_test') break;
    }
    assert.strictEqual(persistedLabel, 'proj_v876_test', `Selected folder must persist across reload, got: ${persistedLabel}`);

    console.log('[Test 2] PASSED: WorkDir Picker API + Chrome UI + Mode Z21 projectCwd + reload persistence.');
  } finally {
    if (ws) {
      try { ws.close(); } catch (wsErr) { console.warn('[verify_v876] ws close notice:', wsErr.message); }
    }
    if (chromeProc && !chromeProc.killed) {
      try { chromeProc.kill(); } catch (cErr) { console.warn('[verify_v876] chrome kill notice:', cErr.message); }
    }
    if (serverProc && !serverProc.killed) {
      try { serverProc.kill(); } catch (sErr) { console.warn('[verify_v876] server kill notice:', sErr.message); }
    }
    await new Promise(r => setTimeout(r, 500));
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch (rmErr) {
      console.warn('[verify_v876] cleanup notice:', rmErr.message);
    }
  }
}

(async () => {
  await runOpenRouterFreeBridgeTests();
  await runWorkDirApiAndChromeUiTests();
  console.log('\nALL_V876_TESTS_PASSED');
  process.exit(0);
})().catch((err) => {
  console.error('V876_TEST_FAILED:', err);
  process.exit(1);
});
