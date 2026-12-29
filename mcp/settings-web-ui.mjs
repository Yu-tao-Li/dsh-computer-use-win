// Static assets for the hardened localhost Standalone Settings Web UI (wcu-settings web).
//
// Security invariants (Tier-A A3):
//   - SHELL_HTML contains ZERO embedded user/settings data, ZERO pairCode, ZERO inline <script>/<style>,
//     and ZERO inline event handlers or style attributes.
//   - Works strictly under CSP:
//       default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self';
//       frame-ancestors 'none'; base-uri 'none'; form-action 'none'
//   - Zero external fonts, CDNs, cookies, or localStorage/sessionStorage token persistence.
//   - Designed to mirror the DSH Desktop settings visual language while staying 100% generic
//     (zero harness-specific filesystem paths or rules in the core runtime).

export const SHELL_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <title>Computer Use Win — 设置</title>
  <link rel="stylesheet" href="/app.css">
</head>
<body>
  <main class="wcu-page">
    <header class="wcu-header">
      <div class="wcu-title-row">
        <div class="wcu-title-left">
          <h1 id="page-title">电脑操控</h1>
          <span id="harness-badge" class="wcu-badge wcu-badge-accent hidden"></span>
          <span id="version-badge" class="wcu-version"></span>
        </div>
        <div class="wcu-title-actions">
          <button id="btn-check-update" type="button" class="wcu-btn wcu-btn-sm">检查更新</button>
          <button id="btn-theme" type="button" class="wcu-btn wcu-btn-sm" aria-label="切换浅色或深色主题">深色</button>
          <button id="btn-lang" type="button" class="wcu-btn wcu-btn-sm" aria-label="切换为英文">EN</button>
          <button id="btn-shutdown" type="button" class="wcu-btn wcu-btn-sm wcu-btn-ghost">关闭设置服务</button>
        </div>
      </div>
      <p id="page-subtitle" class="wcu-subtitle">独立 MCP 本地设置面板 · 可直接调整桌面、浏览器、浮窗与客户端偏好</p>
    </header>

    <section id="pair-box" class="wcu-section hidden" aria-labelledby="pair-heading">
      <div class="wcu-section-head">
        <h2 id="pair-heading">输入一次性配对码</h2>
      </div>
      <p id="pair-hint" class="wcu-hint">请粘贴终端显示的一次性配对码以连接本地设置服务。</p>
      <div class="wcu-inline-row">
        <input id="pair-input" type="password" autocomplete="off" class="wcu-input wcu-grow" placeholder="粘贴一次性配对码">
        <button id="btn-pair" type="button" class="wcu-btn wcu-btn-primary">连接</button>
      </div>
    </section>

    <div id="status-bar" class="wcu-status hidden" role="status" aria-live="polite"></div>

    <section id="corrupt-recovery-box" class="wcu-section wcu-recovery-card hidden" aria-labelledby="corrupt-recovery-title">
      <div class="wcu-section-head">
        <h2 id="corrupt-recovery-title">配置文件已损坏</h2>
      </div>
      <p id="corrupt-recovery-desc" class="wcu-hint">检测到本机配置文件格式损坏，无法加载。可先备份原始损坏文件再恢复默认设置，或手工修复后重新读取。</p>
      <div id="corrupt-recovery-actions" class="wcu-inline-row">
        <button id="btn-corrupt-recover" type="button" class="wcu-btn wcu-btn-primary" data-wcu-corrupt-recover="true" aria-expanded="false">恢复默认并备份损坏配置</button>
        <button id="btn-corrupt-reload" type="button" class="wcu-btn">重新读取</button>
      </div>
      <div id="corrupt-confirm-box" class="wcu-doctor-confirm-box hidden" data-wcu-corrupt-confirm-box="true" role="group">
        <p id="corrupt-confirm-text" class="wcu-doctor-confirm-text"></p>
        <div class="wcu-doctor-confirm-actions">
          <button id="btn-corrupt-confirm" type="button" class="wcu-btn wcu-btn-sm wcu-btn-primary" data-wcu-corrupt-confirm-btn="true">确认备份并恢复默认</button>
          <button id="btn-corrupt-cancel" type="button" class="wcu-btn wcu-btn-sm" data-wcu-corrupt-cancel-btn="true">取消</button>
        </div>
      </div>
    </section>

    <div id="settings-root" class="hidden">
      <!-- 1. Visual Environment Check -->
      <div id="doctor-region" class="wcu-region" role="region" aria-labelledby="doctor-title">
        <div class="wcu-doctor-head">
          <span id="doctor-title" class="wcu-region-title">环境检查</span>
          <span id="doctor-summary" class="wcu-doctor-summary">正在检查…</span>
          <div class="wcu-doctor-tools">
            <button id="btn-copy-doctor" type="button" class="wcu-btn wcu-btn-sm">复制诊断信息</button>
            <button id="btn-doctor" type="button" class="wcu-btn wcu-btn-sm">重新检查</button>
            <button id="btn-toggle-doctor" type="button" class="wcu-btn wcu-btn-sm" aria-expanded="true">收起</button>
          </div>
        </div>
        <div id="doctor-list" class="wcu-doctor-list"></div>
        <details id="doctor-raw-wrap" class="wcu-detail wcu-doctor-raw">
          <summary id="doctor-raw-summary">查看脱敏 JSON 原文</summary>
          <pre id="doctor-out" class="wcu-pre"></pre>
        </details>
      </div>

      <!-- 2. Core Capabilities & Browser -->
      <section class="wcu-section" aria-labelledby="sec-caps-title">
        <div class="wcu-section-head">
          <h2 id="sec-caps-title">总开关与浏览器</h2>
          <span id="sec-caps-tag" class="wcu-tag">修改后需重启 MCP</span>
        </div>
        <div id="sec-caps-grid" class="wcu-grid"></div>
        <div id="sec-browser-lane" class="wcu-lane">
          <div class="wcu-lane-head">
            <h3 id="browser-lane-title">本地浏览器</h3>
            <span id="browser-lane-rec" class="wcu-tag wcu-tag-accent">推荐</span>
            <span id="browser-lane-note" class="wcu-lane-note">连接本地浏览器，保留现有登录状态</span>
          </div>
          <div id="host-pref-browser" class="wcu-host-list hidden"></div>
          <details id="browser-fallback-wrap" class="wcu-detail">
            <summary id="browser-fallback-summary">装不了扩展？查看远程调试连接</summary>
            <div id="sec-browser-fallback" class="wcu-fallback-box"></div>
          </details>
        </div>
      </section>

      <!-- 3. Work Mode, Tools & Task Notes -->
      <section class="wcu-section" aria-labelledby="sec-work-title">
        <div class="wcu-section-head">
          <h2 id="sec-work-title">工作方式与工具</h2>
        </div>
        <div id="sec-work-grid" class="wcu-grid"></div>
        <div id="host-pref-work" class="wcu-host-list hidden"></div>
      </section>

      <!-- 4. Takeover Indicator & Progress Overlay -->
      <section class="wcu-section" aria-labelledby="sec-takeover-title">
        <div class="wcu-section-head">
          <h2 id="sec-takeover-title">接管提示与进度浮窗</h2>
          <span id="sec-takeover-tag" class="wcu-tag wcu-tag-ok">保存后生效</span>
        </div>
        <div id="sec-takeover-main" class="wcu-grid"></div>
        <details id="takeover-more-wrap" class="wcu-detail">
          <summary id="takeover-more-summary">更多外观与浮窗选项</summary>
          <div id="sec-takeover-more" class="wcu-fields"></div>
        </details>
      </section>

      <!-- Optional extra host preferences bucket -->
      <section id="sec-host-extra" class="wcu-section hidden" aria-labelledby="sec-host-extra-title">
        <div class="wcu-section-head">
          <h2 id="sec-host-extra-title">客户端专属偏好</h2>
        </div>
        <div id="host-pref-extra" class="wcu-host-list"></div>
      </section>

      <!-- 5. Manual Resume & Recovery -->
      <section class="wcu-section wcu-section-subtle" aria-labelledby="sec-recovery-title">
        <details id="recovery-wrap" class="wcu-detail">
          <summary id="sec-recovery-title">停止后允许继续操控</summary>
          <p id="recovery-hint" class="wcu-hint">按 Esc 或自定义停止快捷键停止后，如需让运行中的实例继续操控，可向指定实例 PID 或当前客户端全部已停止实例发送恢复请求。</p>
          <div class="wcu-inline-row wcu-recovery-row">
            <input id="resume-pid" type="text" inputmode="numeric" autocomplete="off" placeholder="输入实例 PID" class="wcu-input wcu-pid-input">
            <button id="btn-resume-pid" type="button" class="wcu-btn wcu-btn-sm">允许指定 PID 继续操控</button>
            <button id="btn-resume-all" type="button" class="wcu-btn wcu-btn-sm">允许当前客户端全部实例继续操控</button>
          </div>
        </details>
      </section>

      <!-- Fallback buckets kept for minimal-DOM test harness compatibility (unused in full layout) -->
      <div id="hot-fields" class="hidden"></div>
      <div id="restart-fields" class="hidden"></div>

      <!-- Sticky Save Bar -->
      <footer id="save-bar" class="wcu-savebar" role="region" aria-label="保存操作栏">
        <div class="wcu-savebar-inner">
          <div class="wcu-savebar-meta">
            <span id="dirty-summary" class="wcu-dirty-text">本机设置已保存</span>
            <span id="dirty-restart-pill" class="wcu-tag wcu-tag-warn hidden">含需重启项</span>
          </div>
          <div class="wcu-savebar-actions">
            <button id="btn-reset" type="button" class="wcu-btn wcu-btn-ghost">恢复操控默认设置</button>
            <button id="btn-save" type="button" class="wcu-btn wcu-btn-primary">保存设置</button>
          </div>
        </div>
      </footer>
    </div>
  </main>
  <script src="/app.js"></script>
</body>
</html>
`;

export const SHELL_CSS = `:root{
  --wcu-bg:#f4f5f8;
  --wcu-card:#ffffff;
  --wcu-card-stroke:rgba(15,23,42,.12);
  --wcu-sunken:#f1f3f7;
  --wcu-control:#ffffff;
  --wcu-fg:#111827;
  --wcu-muted:#525866;
  --wcu-subtle:#717784;
  --wcu-line:rgba(15,23,42,.09);
  --wcu-line-strong:rgba(15,23,42,.18);
  --wcu-hover:rgba(15,23,42,.05);
  --wcu-accent:#3b6ee8;
  --wcu-accent-soft:rgba(59,110,232,.1);
  --wcu-accent-stroke:rgba(59,110,232,.42);
  --wcu-primary:#111318;
  --wcu-primary-fg:#ffffff;
  --wcu-ok:#157347;
  --wcu-ok-soft:rgba(21,115,71,.1);
  --wcu-warn:#9a5500;
  --wcu-warn-soft:rgba(154,85,0,.1);
  --wcu-err:#c62828;
  --wcu-err-soft:rgba(198,40,40,.1);
  --wcu-shadow:0 8px 28px rgba(15,23,42,.08);
  color-scheme:light;
}
@media (prefers-color-scheme: dark){
  :root:not([data-theme="light"]){
    --wcu-bg:#14161a;
    --wcu-card:#1c1f26;
    --wcu-card-stroke:rgba(255,255,255,.11);
    --wcu-sunken:#232731;
    --wcu-control:#171a20;
    --wcu-fg:#eceff4;
    --wcu-muted:#a8b0be;
    --wcu-subtle:#949dad;
    --wcu-line:rgba(255,255,255,.11);
    --wcu-line-strong:rgba(255,255,255,.20);
    --wcu-hover:rgba(255,255,255,.07);
    --wcu-accent:#5a8df8;
    --wcu-accent-soft:rgba(90,141,248,.14);
    --wcu-accent-stroke:rgba(90,141,248,.48);
    --wcu-primary:#eceff4;
    --wcu-primary-fg:#111318;
    --wcu-ok:#4ade80;
    --wcu-ok-soft:rgba(74,222,128,.12);
    --wcu-warn:#fbbf24;
    --wcu-warn-soft:rgba(251,191,36,.12);
    --wcu-err:#f87171;
    --wcu-err-soft:rgba(248,113,113,.12);
    --wcu-shadow:0 12px 32px rgba(0,0,0,.38);
    color-scheme:dark;
  }
}
:root[data-theme="dark"]{
  --wcu-bg:#14161a;
  --wcu-card:#1c1f26;
  --wcu-card-stroke:rgba(255,255,255,.11);
  --wcu-sunken:#232731;
  --wcu-control:#171a20;
  --wcu-fg:#eceff4;
  --wcu-muted:#a8b0be;
  --wcu-subtle:#949dad;
  --wcu-line:rgba(255,255,255,.11);
  --wcu-line-strong:rgba(255,255,255,.20);
  --wcu-hover:rgba(255,255,255,.07);
  --wcu-accent:#5a8df8;
  --wcu-accent-soft:rgba(90,141,248,.14);
  --wcu-accent-stroke:rgba(90,141,248,.48);
  --wcu-primary:#eceff4;
  --wcu-primary-fg:#111318;
  --wcu-ok:#4ade80;
  --wcu-ok-soft:rgba(74,222,128,.12);
  --wcu-warn:#fbbf24;
  --wcu-warn-soft:rgba(251,191,36,.12);
  --wcu-err:#f87171;
  --wcu-err-soft:rgba(248,113,113,.12);
  --wcu-shadow:0 12px 32px rgba(0,0,0,.38);
  color-scheme:dark;
}
*{box-sizing:border-box}
body{
  margin:0;
  background:var(--wcu-bg);
  color:var(--wcu-fg);
  font:14px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei UI","Microsoft YaHei",sans-serif;
  -webkit-font-smoothing:antialiased;
}
.hidden{display:none!important}
.wcu-page{max-width:680px;margin:0 auto;padding:22px 18px 96px}
.wcu-header{margin-bottom:14px}
.wcu-title-row{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.wcu-title-left{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;min-width:0}
.wcu-title-left h1{margin:0;font-size:20px;line-height:1.3;font-weight:700;letter-spacing:-.01em}
.wcu-version{font-size:12.5px;color:var(--wcu-subtle);font-weight:500}
.wcu-title-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.wcu-subtitle{margin:5px 0 0;font-size:12.5px;color:var(--wcu-muted)}
.wcu-badge{display:inline-flex;align-items:center;height:20px;padding:0 7px;border-radius:5px;font-size:11px;font-weight:500;background:transparent;border:1px solid var(--wcu-line-strong);color:var(--wcu-muted)}
.wcu-badge-accent{background:transparent;color:var(--wcu-accent);border:1px solid var(--wcu-accent-stroke)}

.wcu-region,.wcu-section{
  background:var(--wcu-card);
  border:1px solid var(--wcu-card-stroke);
  border-radius:16px;
  padding:14px 16px;
  margin-bottom:12px;
}
.wcu-section-subtle{padding:10px 16px}
.wcu-section-head{
  display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:10px;min-height:24px;
}
.wcu-section-head h2,.wcu-region-title{margin:0;font-size:15px;font-weight:600;line-height:1.4;color:var(--wcu-fg)}
.wcu-tag{
  display:inline-flex;align-items:center;height:20px;padding:0 6px;border-radius:5px;
  border:1px solid var(--wcu-line-strong);background:transparent;font-size:11px;line-height:1;color:var(--wcu-muted);white-space:nowrap;
}
.wcu-tag-accent{color:var(--wcu-muted);border-color:var(--wcu-line-strong);background:transparent;font-weight:500}
.wcu-tag-ok{color:var(--wcu-ok);border-color:color-mix(in srgb,var(--wcu-ok) 45%,transparent);background:transparent}
.wcu-tag-warn{color:var(--wcu-warn);border-color:color-mix(in srgb,var(--wcu-warn) 45%,transparent);background:transparent}
.wcu-hint{margin:4px 0 0;font-size:12px;line-height:1.55;color:var(--wcu-subtle)}

/* Status banner */
.wcu-status{
  margin-bottom:12px;padding:10px 14px;border-radius:12px;font-size:13px;line-height:1.5;
  background:var(--wcu-accent-soft);border:1px solid var(--wcu-accent-stroke);color:var(--wcu-fg);
}
.wcu-status.err{background:var(--wcu-err-soft);border-color:color-mix(in srgb,var(--wcu-err) 50%,transparent);color:var(--wcu-err)}
.wcu-status.ok{background:var(--wcu-ok-soft);border-color:color-mix(in srgb,var(--wcu-ok) 45%,transparent);color:var(--wcu-ok)}
.wcu-recovery-card{border-color:color-mix(in srgb,var(--wcu-err) 45%,transparent)}
.wcu-field-error{margin:4px 0 0;font-size:12px;line-height:1.45;color:var(--wcu-err)}
.wcu-input[aria-invalid="true"]{border-color:var(--wcu-err)}

/* Buttons */
.wcu-btn{
  display:inline-flex;align-items:center;justify-content:center;gap:6px;
  height:34px;padding:0 14px;border-radius:8px;border:1px solid var(--wcu-line-strong);
  background:var(--wcu-control);color:var(--wcu-fg);font:500 13px/1 inherit;cursor:pointer;white-space:nowrap;
  transition:background .14s,border-color .14s,opacity .14s;
}
.wcu-btn:hover:not(:disabled){background:var(--wcu-hover)}
.wcu-btn:focus-visible{outline:2px solid var(--wcu-accent);outline-offset:2px}
.wcu-btn:disabled{opacity:.45;cursor:not-allowed}
.wcu-btn-sm{height:28px;padding:0 10px;border-radius:8px;font-size:12px}
.wcu-btn-primary{background:var(--wcu-primary);border-color:transparent;color:var(--wcu-primary-fg);font-weight:600}
.wcu-btn-primary:hover:not(:disabled){background:var(--wcu-primary);opacity:.88}
.wcu-btn-ghost{background:transparent;border-color:transparent;color:var(--wcu-muted)}
.wcu-btn-ghost:hover:not(:disabled){background:var(--wcu-hover);color:var(--wcu-fg)}
.wcu-btn-accent{background:var(--wcu-accent);border-color:transparent;color:#fff;font-weight:600}
.wcu-btn-accent:hover:not(:disabled){background:var(--wcu-accent);opacity:.9}

/* Doctor Panel */
.wcu-doctor-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.wcu-doctor-summary{display:inline-flex;align-items:center;gap:6px;font-size:12.5px;color:var(--wcu-muted)}
.wcu-doctor-summary[data-status]::before{content:'';width:8px;height:8px;border-radius:999px;flex:none;background:currentColor}
.wcu-doctor-summary[data-status="ok"]{color:var(--wcu-ok)}
.wcu-doctor-summary[data-status="warn"]{color:var(--wcu-warn)}
.wcu-doctor-summary[data-status="error"]{color:var(--wcu-err)}
.wcu-doctor-tools{display:inline-flex;align-items:center;gap:6px;margin-left:auto;flex-wrap:wrap}
.wcu-doctor-list{display:flex;flex-direction:column;gap:8px;margin-top:10px}
.wcu-doctor-layer{
  padding:10px 12px;border-radius:12px;border:1px solid var(--wcu-line);background:var(--wcu-sunken);
}
.wcu-doctor-layer-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.wcu-doctor-badge{
  display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;
  font-size:11.5px;font-weight:600;border:1px solid currentColor;
}
.wcu-doctor-badge[data-status="ok"]{color:var(--wcu-ok);background:var(--wcu-ok-soft)}
.wcu-doctor-badge[data-status="warn"]{color:var(--wcu-warn);background:var(--wcu-warn-soft)}
.wcu-doctor-badge[data-status="error"]{color:var(--wcu-err);background:var(--wcu-err-soft)}
.wcu-doctor-name{font-size:13px;font-weight:600;color:var(--wcu-fg)}
.wcu-doctor-detail{margin:4px 0 0;font-size:12px;line-height:1.5;color:var(--wcu-muted);overflow-wrap:anywhere}
.wcu-doctor-layer-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-left:auto}
.wcu-doctor-confirm-box{
  margin-top:8px;padding:9px 11px;border-radius:10px;
  border:1px solid var(--wcu-line-strong);background:var(--wcu-control);
  display:flex;flex-direction:column;gap:8px;
}
.wcu-doctor-confirm-text{margin:0;font-size:12px;line-height:1.55;color:var(--wcu-fg);overflow-wrap:anywhere}
.wcu-doctor-confirm-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.wcu-doctor-raw{margin-top:8px}
.wcu-pre{
  margin:6px 0 0;padding:10px 12px;border-radius:10px;background:var(--wcu-control);
  border:1px solid var(--wcu-line);font:12px/1.5 Consolas,"Cascadia Mono",monospace;
  color:var(--wcu-muted);overflow:auto;white-space:pre-wrap;
}

/* Grid & Setting Tiles */
.wcu-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px 16px}
@media (max-width:600px){.wcu-grid{grid-template-columns:1fr}}
.wcu-tile{
  display:flex;align-items:flex-start;gap:11px;min-width:0;
  padding:8px 10px;border-radius:12px;border:1px solid transparent;transition:background .14s,border-color .14s;
}
.wcu-tile:hover{background:var(--wcu-hover)}
.wcu-tile-wide{grid-column:1/-1}
.wcu-tile-art{
  flex:none;width:44px;height:36px;border-radius:9px;background:var(--wcu-sunken);
  border:1px solid var(--wcu-line);display:flex;align-items:center;justify-content:center;color:var(--wcu-accent);
}
.wcu-tile-art svg{width:24px;height:24px;display:block;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
.wcu-tile-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:3px}
.wcu-tile-head{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:24px}
.wcu-tile-label-wrap{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}
.wcu-tile-label{font-size:13.5px;font-weight:600;color:var(--wcu-fg);cursor:pointer;line-height:1.35}
.wcu-tile-desc{margin:0;font-size:12px;line-height:1.45;color:var(--wcu-subtle)}

/* Host preference featured card inside Browser Lane */
.wcu-lane{margin-top:12px;padding-top:12px;border-top:1px solid var(--wcu-line)}
.wcu-lane-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px}
.wcu-lane-head h3{margin:0;font-size:13.5px;font-weight:600;color:var(--wcu-fg)}
.wcu-lane-note{font-size:12px;color:var(--wcu-subtle)}
.wcu-host-list{display:flex;flex-direction:column;gap:8px;margin-bottom:8px}
.wcu-host-card{
  display:flex;align-items:flex-start;gap:12px;padding:12px 14px;border-radius:12px;
  background:var(--wcu-sunken);border:1px solid var(--wcu-line-strong);transition:border-color .15s,background .15s;
}
.wcu-host-card[data-checked="true"]{border-color:var(--wcu-accent-stroke);background:var(--wcu-accent-soft)}
.wcu-host-card .wcu-tile-art{background:var(--wcu-control)}
.wcu-host-meta{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:2px}
.wcu-fallback-box{
  margin-top:6px;padding:10px 12px;border-radius:12px;background:var(--wcu-sunken);border:1px solid var(--wcu-line);
}
.wcu-risk-note{margin:6px 0 0;font-size:12px;line-height:1.5;color:var(--wcu-subtle)}

/* Pill Switch (DSH exact style) */
input[type="checkbox"][role="switch"]{
  appearance:none;-webkit-appearance:none;flex:none;
  width:38px;height:22px;margin:0;border-radius:999px;
  background:var(--wcu-line-strong);position:relative;cursor:pointer;
  transition:background .15s;border:0;
}
input[type="checkbox"][role="switch"]::after{
  content:"";position:absolute;top:2px;left:2px;width:18px;height:18px;
  border-radius:50%;background:#ffffff;box-shadow:0 1px 3px rgba(0,0,0,.28);
  transition:transform .15s;
}
input[type="checkbox"][role="switch"]:checked{background:var(--wcu-accent)}
input[type="checkbox"][role="switch"]:checked::after{transform:translateX(16px)}
input[type="checkbox"][role="switch"]:focus-visible{outline:2px solid var(--wcu-accent);outline-offset:2px}
input[type="checkbox"][role="switch"]:disabled{opacity:1;cursor:not-allowed;background:color-mix(in srgb,var(--wcu-fg) 14%,var(--wcu-card));box-shadow:inset 0 0 0 1px var(--wcu-line)}
input[type="checkbox"][role="switch"]:disabled::after{opacity:.72}
input[type="checkbox"][role="switch"]:checked:disabled{background:color-mix(in srgb,var(--wcu-accent) 52%,var(--wcu-card));box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--wcu-accent) 68%,transparent)}
input[type="checkbox"][role="switch"]:checked:disabled::after{opacity:.94}
:root[data-theme="dark"] input[type="checkbox"][role="switch"]:disabled{background:rgba(255,255,255,.13);box-shadow:inset 0 0 0 1px rgba(255,255,255,.22)}
:root[data-theme="dark"] input[type="checkbox"][role="switch"]:disabled::after{background:#b8bcc6;opacity:.85}
:root[data-theme="dark"] input[type="checkbox"][role="switch"]:checked:disabled{background:#34569e;box-shadow:inset 0 0 0 1px #5f87e6}
:root[data-theme="dark"] input[type="checkbox"][role="switch"]:checked:disabled::after{background:#e5ecff;opacity:1}
:root[data-theme="dark"] .wcu-tile-art{background:#252a35;border-color:rgba(255,255,255,.14)}
@media (prefers-color-scheme: dark){
  :root:not([data-theme="light"]) input[type="checkbox"][role="switch"]:disabled{background:rgba(255,255,255,.13);box-shadow:inset 0 0 0 1px rgba(255,255,255,.22)}
  :root:not([data-theme="light"]) input[type="checkbox"][role="switch"]:disabled::after{background:#b8bcc6;opacity:.85}
  :root:not([data-theme="light"]) input[type="checkbox"][role="switch"]:checked:disabled{background:#34569e;box-shadow:inset 0 0 0 1px #5f87e6}
  :root:not([data-theme="light"]) input[type="checkbox"][role="switch"]:checked:disabled::after{background:#e5ecff;opacity:1}
  :root:not([data-theme="light"]) .wcu-tile-art{background:#252a35;border-color:rgba(255,255,255,.14)}
}

/* Controls */
.wcu-input,.wcu-select{
  width:100%;min-height:32px;padding:5px 10px;border-radius:8px;
  border:1px solid var(--wcu-line-strong);background:var(--wcu-control);color:var(--wcu-fg);
  font:inherit;font-size:13px;
}
.wcu-select{cursor:pointer}
.wcu-input:focus-visible,.wcu-select:focus-visible{outline:2px solid var(--wcu-accent);outline-offset:1px}
.wcu-inline-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:8px}
.wcu-grow{flex:1;min-width:160px}
.wcu-pid-input{width:140px}

/* Shortcut & Opacity widgets */
.wcu-shortcut-row{display:flex;align-items:center;gap:5px;flex-wrap:nowrap;margin-top:4px}
.wcu-shortcut-row .wcu-input{flex:1;min-width:76px;padding:4px 8px;min-height:28px;font-family:Consolas,"Cascadia Mono",monospace;font-size:12px}
.wcu-shortcut-row .wcu-btn-sm{padding:0 8px;height:28px;font-size:11.5px;flex:none}
.wcu-shortcut-row .wcu-input[data-recording="true"]{border-color:var(--wcu-accent);box-shadow:0 0 0 2px var(--wcu-accent-soft)}
.wcu-opacity-row{display:flex;align-items:center;gap:8px;margin-top:2px}
.wcu-opacity-row input[type="range"]{flex:1;accent-color:var(--wcu-accent);cursor:pointer}
.wcu-opacity-row input[type="number"]{width:68px;text-align:center}

/* Collapsible details & secondary fields grid */
.wcu-detail>summary{
  cursor:pointer;list-style:none;display:flex;align-items:center;gap:7px;
  padding:8px 0 2px;font-size:13px;font-weight:600;color:var(--wcu-fg);user-select:none;
}
.wcu-detail>summary::-webkit-details-marker{display:none}
.wcu-detail>summary::before{
  content:"";width:0;height:0;border-style:solid;border-width:4.5px 0 4.5px 6px;
  border-color:transparent transparent transparent currentColor;opacity:.55;transition:transform .15s;
}
.wcu-detail[open]>summary::before{transform:rotate(90deg)}
.wcu-fields{
  display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px 16px;
  margin-top:10px;padding-top:10px;border-top:1px solid var(--wcu-line);
}
@media (max-width:600px){.wcu-fields{grid-template-columns:1fr}}
.wcu-field-row{display:flex;flex-direction:column;gap:5px;min-width:0}
.wcu-field-row-inline{display:flex;align-items:center;justify-content:space-between;gap:10px;min-height:36px}
.wcu-field-row label,.wcu-field-row-inline label{font-size:12.5px;font-weight:600;color:var(--wcu-fg);cursor:pointer}
.wcu-recovery-row{margin-top:10px}

/* Sticky Save Bar */
.wcu-savebar{
  position:fixed;left:0;right:0;bottom:0;z-index:20;
  padding:10px 16px;
  background:color-mix(in srgb,var(--wcu-card) 92%,transparent);
  backdrop-filter:blur(10px);
  border-top:1px solid var(--wcu-card-stroke);
  box-shadow:var(--wcu-shadow);
}
.wcu-savebar-inner{
  max-width:680px;margin:0 auto;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;
}
.wcu-savebar-meta{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.wcu-dirty-text{font-size:13px;font-weight:500;color:var(--wcu-muted)}
.wcu-dirty-text[data-dirty="true"]{color:var(--wcu-fg);font-weight:600}
.wcu-savebar-actions{display:flex;align-items:center;gap:8px}
`;

export const SHELL_JS = `(() => {
  'use strict';
  let sessionToken = null;
  let currentVersion = 0;
  let currentHostVersion = 0;
  let fieldMeta = {};
  let hotKeys = [];
  let restartKeys = [];
  let loadedValues = {};
  let savedSettings = {};
  let defaultIndicatorTexts = null;
  let hostPrefs = null;
  let hostLoadedValues = {};
  let harnessNamespace = 'wincu';
  let harnessDisplayName = 'Computer Use Win';
  let packageVersion = '';
  let lastDoctor = null;
  let doctorExpanded = true;
  let aclConfirmOpen = false;
  let aclResetBusy = false;
  let corruptRecoveryState = null;
  let corruptConfirmOpen = false;
  let corruptRecoverBusy = false;
  let lang = 'zh';
  let theme = 'auto';

  const $ = id => document.getElementById(id);
  const statusEl = $('status-bar');
  const richLayout = Boolean($('sec-caps-grid') && $('sec-work-grid') && $('sec-takeover-main'));

  const COPY = {
    zh: {
      docTitle: 'Computer Use Win — 设置',
      pageTitle: '电脑操控',
      subtitle: '独立 MCP 本地设置面板 · 可直接调整桌面、浏览器、浮窗与客户端偏好',
      checkUpdate: '检查更新',
      shutdown: '关闭设置服务',
      themeDark: '深色',
      themeLight: '浅色',
      themeAria: '切换浅色或深色主题',
      langToggle: 'EN',
      langAria: '切换为英文',
      saveBarAria: '保存操作栏',
      pairTitle: '输入一次性配对码',
      pairHint: '请粘贴终端显示的一次性配对码以连接本地设置服务。',
      pairPlaceholder: '粘贴一次性配对码',
      pairBtn: '连接',
      doctorTitle: '环境检查',
      doctorChecking: '正在检查…',
      doctorOkAll: '检查通过（{total}/{total}）',
      doctorEmpty: '暂无检查项',
      doctorSummary: '{ok} 正常 · {warn} 需注意 · {err} 异常',
      doctorCopy: '复制诊断信息',
      doctorCopied: '已复制诊断信息到剪贴板。',
      doctorCopyFail: '未能访问剪贴板，可展开下方 JSON 手动复制。',
      doctorRefresh: '重新检查',
      doctorExpand: '展开',
      doctorCollapse: '收起',
      doctorRawSummary: '查看脱敏 JSON 原文',
      statusOk: '✓ 正常',
      statusWarn: '⚠ 需注意',
      statusErr: '✕ 异常',
      secCaps: '总开关与浏览器',
      secCapsTag: '修改后需重启 MCP',
      browserLaneTitle: '本地浏览器',
      browserLaneRec: '推荐',
      browserLaneNote: '连接本地浏览器，保留现有登录状态',
      browserFallbackSummary: '装不了扩展？查看远程调试连接',
      browserAttachRisk: '仅在浏览器扩展不可用时开启。开启后远程调试端口可被本机同账户程序访问，每次连接需在浏览器中确认。',
      secWork: '工作方式与工具',
      secTakeover: '接管提示与进度浮窗',
      secTakeoverTag: '保存后生效',
      takeoverMoreSummary: '更多外观与浮窗选项',
      secHostExtra: '客户端专属偏好',
      recoveryTitle: '停止后允许继续操控',
      recoveryHint: '按 Esc 或自定义停止快捷键停止后，如需让运行中的实例继续操控，可向指定实例 PID 或当前客户端全部已停止实例发送恢复请求。',
      resumePidPlaceholder: '输入实例 PID',
      resumePidBtn: '允许指定 PID 继续操控',
      resumeAllBtn: '允许当前客户端全部实例继续操控',
      saveBtn: '保存设置',
      resetBtn: '恢复操控默认设置',
      tagHot: '保存后生效',
      tagRestart: '需重启',
      syncedText: '本机设置已保存',
      dirtyText: '有 {n} 项未保存更改',
      dirtyRestartPill: '含 {n} 项需重启 MCP',
      dirtyHotPill: '保存后生效',
      invalidInputSummary: '请先修正无效输入',
      fieldEmptyInt: '「{label}」不能为空，请输入 {min}–{max} 之间的整数。',
      fieldInvalidInt: '「{label}」必须是 {min}–{max} 之间的整数。',
      corruptRecoveryTitle: '配置文件已损坏',
      corruptRecoveryDesc: '检测到本机 settings.json 格式损坏，无法正常加载。您可以先保留原始损坏文件备份再恢复默认设置，或手工修复后重新读取。',
      corruptRecoverBtn: '恢复默认并备份损坏配置',
      corruptRecovering: '正在备份并恢复…',
      corruptReloadBtn: '重新读取',
      corruptConfirmText: '确认后将先把当前损坏的 settings.json 原始字节备份为同目录的 settings.corrupt-<时间戳>.json（不会覆盖已有备份），再写入干净的默认设置。若配置文件已被其他程序修复，本次操作会自动取消且不覆盖。',
      corruptConfirmBtn: '确认备份并恢复默认',
      corruptCancelBtn: '取消',
      corruptRecoverDone: '已将损坏配置备份为 {backup} 并恢复默认设置；请重启对应 MCP 客户端以重新启用工具。',
      corruptReloaded: '已重新读取配置文件。',
      recordKey: '录制',
      recordingKey: '请按组合键…',
      clearKey: '清空',
      stopShortcutPlaceholder: 'Esc（默认）',
      connected: '已连接本地设置服务。',
      noChanges: '未检测到修改项。',
      savedHot: '本机设置已保存，无需重启即可生效。',
      savedRestart: '本机设置已保存：[{keys}] 需重启对应 MCP 客户端后生效。',
      savedHostOnly: '已保存客户端偏好设置。',
      partialMainSavedPrefix: '本机操控设置已保存，但客户端偏好未保存：',
      resetDone: '已恢复操控默认设置。',
      resetDoneRestart: '已恢复操控默认设置，请重启对应 MCP 客户端以使全部更改生效。',
      doctorRefreshed: '环境检查已更新。',
      checkingUpdate: '正在检查更新…',
      updateAvail: '发现新版 v{latest}（当前 v{cur}），请运行：{cmd} 后重启 MCP 客户端。',
      updateLatest: '当前已是最新稳定版 v{cur}（远端 v{latest}）。',
      shuttingDown: '本地设置服务已关闭，可安全关闭此标签页。',
      invalidPid: '请输入有效的正整数实例 PID。',
      resumedPid: '已向 PID {pid} 发送恢复请求。',
      resumedAll: '已向当前客户端全部已停止实例发送恢复请求。',
      keyConflict: '浮窗锁定快捷键不能与停止快捷键相同。',
      extMissingHint: '未找到扩展连接文件（可选）。如需操控本地浏览器，请安装 Computer Use Win 浏览器连接扩展。',
      aclResetBtn: '重设数据目录权限',
      aclResetRunning: '正在重设…',
      aclResetConfirm: '仅将 CUWin 数据目录自身权限收紧为仅当前用户、SYSTEM 与管理员可访问（移除 Codex 沙箱等其他用户组的继承授权，被移除授权的工具将无法再读取该目录；绝不修改父目录 AppData 或用户目录权限），完成后自动重新检查。',
      aclResetConfirmUnresolved: '检测到未解析的账户 SID，请先确认它不是离线域账户。确认后仅将 CUWin 数据目录自身权限收紧为仅当前用户、SYSTEM 与管理员可访问（移除 Codex 沙箱等其他用户组的继承授权，被移除授权的工具将无法再读取该目录；绝不修改父目录 AppData 或用户目录权限），并重新检查。',
      aclResetConfirmBtn: '确认重设权限',
      aclResetCancelBtn: '取消',
      aclResetDone: '已收紧 CUWin 数据目录权限并重新检查。',
      httpError: '请求失败（HTTP {status}）。',
      errors: {
        PAIR_CODE_EXPIRED_OR_USED: '配对码已失效或已使用，请在终端重新启动设置服务获取新配对码。',
        INVALID_PAIR_CODE: '配对码不正确，请核对终端显示的内容后重试。',
        UNAUTHORIZED: '会话未授权或已失效，请重新打开设置页面。',
        FORBIDDEN_HOST: '访问地址不受支持，请通过终端给出的本机地址打开。',
        FORBIDDEN_ORIGIN: '请求来源未通过校验，请直接在本机设置页面操作。',
        FORBIDDEN_FETCH_SITE: '跨站请求已被拒绝，请直接在本机设置页面操作。',
        QUERY_PARAMETERS_NOT_ALLOWED: '此服务不支持在网址中附加查询参数。',
        STANDALONE_SETTINGS_VERSION_CONFLICT: '设置已在其他窗口被修改，请刷新页面后重试。',
        HOST_PREFERENCE_VERSION_CONFLICT: '客户端偏好已在其他位置被修改，请刷新页面后重试。',
        STANDALONE_SETTINGS_LOCK_TIMEOUT: '配置文件正被其他进程占用，请稍后重试。',
        INSTALLER_LOCK_TIMEOUT: '客户端配置正被其他进程占用，请稍后重试。',
        EXPERIENCE_BUSY: '配置文件正忙，请稍后重试。',
        STANDALONE_SETTINGS_CORRUPT: '本机配置文件已损坏或格式无效，请使用下方“恢复默认并备份损坏配置”重新生成，或手工修复后重新读取。',
        STANDALONE_SETTINGS_UNREADABLE: '无法读取本机配置文件（可能是权限不足、文件被占用或磁盘 I/O 错误），请检查文件权限或占用情况后重试。',
        STANDALONE_SETTINGS_ALREADY_VALID: '本机配置文件当前已有效或不存在，未执行覆盖；已重新读取最新状态。',
        STANDALONE_SETTINGS_CONCURRENT_MODIFICATION: '本机配置文件在读取后发生了变化，为避免数据丢失已取消恢复；已刷新当前状态，请核对后再操作。',
        STANDALONE_SETTINGS_BACKUP_FAILED: '创建损坏配置文件备份失败，已中止恢复且未修改原文件，请检查磁盘空间和目录权限。',
        INVALID_EXPECTED_CORRUPT_HASH: '配置文件校验摘要无效，请刷新页面后重试。',
        RECOVERY_ERROR: '恢复配置文件失败，请重试。',
        INVALID_WCU_DATA_DIR: '数据目录路径未通过安全检查（不支持符号链接或目录联接），已拒绝访问。',
        WCU_DATA_ROOT_ACL_FAILED: '数据目录未通过私有 NTFS 权限校验，已拒绝写入。',
        STANDALONE_SETTINGS_UNKNOWN_KEY: '包含不支持在此处修改的设置项。',
        STANDALONE_SETTINGS_INVALID_VALUE: '部分设置项的值无效，请检查后重试。',
        STANDALONE_SETTINGS_INVALID_PAYLOAD: '提交的设置数据格式无效。',
        STANDALONE_SETTINGS_UNSAFE_PATH: '配置文件路径未通过安全检查，已拒绝读写。',
        STANDALONE_SETTINGS_TOO_LARGE: '本机配置文件体积超出限制，无法读取。',
        STANDALONE_SETTINGS_UNAVAILABLE: '当前模式下不可使用独立本机设置。',
        INVALID_EXPECTED_VERSION: '设置版本校验参数无效，请刷新页面后重试。',
        INVALID_HOST_PREFERENCE: '客户端偏好参数无效。',
        HOST_PREFERENCES_UNAVAILABLE: '当前会话未提供可修改的客户端偏好。',
        INVALID_PID: '请输入有效的正整数实例 PID。',
        INVALID_RESUME_TARGET: '请指定要恢复的实例 PID，或选择当前客户端全部实例。',
        STANDALONE_RESUME_UNAVAILABLE: '当前模式下不可发送恢复请求。',
        NPM_CHECK_FAILED: '检查更新失败，请检查网络连接后稍后重试。',
        MISSING_PATCH_OBJECT: '缺少要保存的设置内容。',
        NOT_FOUND: '请求的接口不存在。',
        METHOD_NOT_ALLOWED: '不支持此请求方式。',
        INTERNAL_ERROR: '本地设置服务发生内部错误，请重试。',
        SETTINGS_ERROR: '保存设置失败，请重试。',
        RESET_ERROR: '恢复操控默认设置失败，请重试。',
        BODY_TOO_LARGE: '请求内容过大，已拒绝处理。',
        UNSUPPORTED_MEDIA_TYPE: '请求格式不受支持。',
        CONFIRMATION_REQUIRED: '需要明确确认后才能重设数据目录权限。',
        STORAGE_REPARSE_POINT_DENIED: '检测到符号链接或目录联接（Reparse Point），已拒绝修改权限。',
        STORAGE_ACL_DENIED: '数据目录未通过私有 NTFS 权限校验，请检查目录所有者与权限。',
        WCU_ACL_RESET_FAILED: '重设 CUWin 数据目录权限失败，请检查权限后重试。',
        WCU_ACL_RESET_TIMEOUT: '重设 CUWin 数据目录权限超时（超过 45 秒）；该操作具有幂等性，不会修改父目录，可安全重试。',
        WCU_ACL_RESET_OWNER_DENIED: '数据目录所有者不是当前账户或本机管理员，已拒绝重设权限，请先核对目录归属。',
        WCU_ACL_RESET_UNSAFE_PATH: '目标目录不符合 CUWin 自身私有数据目录安全边界，已拒绝重设权限。',
        ELOOP: '检测到符号链接、目录联接或硬链接，已拒绝修改权限。',
        UNSUPPORTED_FIELD: '请求包含不支持的字段，已拒绝处理。',
      },
      fields: {
        computerUseEnabled: { label: '桌面操控', desc: '允许操控 Windows 桌面程序、鼠标和键盘。' },
        browserEnabled: { label: '浏览器操控', desc: '优先通过浏览器操作网页。关闭后，若已开启桌面操控，仍可操作浏览器窗口。' },
        browserVisible: { label: '显示专用浏览器窗口', desc: '关闭后，专用浏览器在后台运行，不弹出可见窗口。' },
        browserAttachUser: { label: '远程调试连接', desc: '备用方案：通过远程调试端口连接本地浏览器。' },
        desktopTarget: { label: '桌面模式', desc: '决定操控桌面应用时是否优先在后台减少打扰。' },
        toolPreset: { label: '工具加载', desc: '加载的工具越少，越节省模型上下文占用。' },
        learningMode: { label: '操作经验', desc: '按需（说“学一下”）或自动记录常用应用与网页的稳定操作经验。' },
        preventSleepDuringTasks: { label: '任务期间防止睡眠', desc: '任务进行期间防止系统自动睡眠，允许息屏，任务结束后恢复。' },
        indicatorEnabled: { label: '边缘与提示条', desc: '操控鼠标键盘时屏幕边缘发光并显示状态提示条。' },
        cursorIndicatorEnabled: { label: '突出显示鼠标', desc: '在鼠标位置显示蓝色光晕光标，移动轨迹一目了然。' },
        progressOverlayEnabled: { label: '进度浮窗', desc: '在屏幕一角实时显示任务进度和当前操作。锁定后可点击浮窗下方的内容。' },
        physicalEscOnly: { label: '忽略模拟 Esc', desc: '忽略 Windows 标记的模拟 Esc。远程使用前，请先设置并测试其他停止快捷键。' },
        privacyCurtainEnabled: { label: '密码框保护与隐私幕布', desc: '默认开启。关闭后将持久记住选择，桌面与直连浏览器（CDP/BiDi）不再因密码框自动拦截或开启隐私幕布（浏览器扩展端本地密码保护与 UAC 仍生效）。' },
        stopShortcut: { label: '停止快捷键', desc: '可在 Esc 之外额外录制一组停止快捷键，用于停止前台桌面操作。' },
        indicatorText: { label: '提示条文字', desc: '留空则按当前客户端名称自动显示默认提示文字。' },
        indicatorStopHint: { label: '提示条显示停止键', desc: '在提示条文字尾部附上“按 Esc 停止”提示。' },
        indicatorPosition: { label: '提示条位置', desc: '提示条停靠在屏幕顶部还是底部。' },
        progressOverlayOpacity: { label: '浮窗不透明度（%）', desc: '范围 40%–100%。数值越高，浮窗越不透明。' },
        progressOverlayPosition: { label: '浮窗位置', desc: '选择进度浮窗默认停靠的屏幕角落。' },
        progressOverlayLocked: { label: '锁定浮窗', desc: '锁定后可点击浮窗下方的内容。' },
        progressLockShortcut: { label: '浮窗锁定快捷键', desc: '留空则不启用；按组合键快速锁定或解锁浮窗。' },
      },
      enums: {
        desktopTarget: { '': '默认', quiet: '少打扰（推荐）', fast: '前台操作', hyperv: '虚拟机' },
        toolPreset: { full: '全部', lite: '常用', lazy: '按需加载', custom: '自定义' },
        learningMode: { explicit: '说了才学（推荐）', auto: '自动记录', off: '关闭' },
        indicatorPosition: { top: '顶部', bottom: '底部' },
        progressOverlayPosition: {
          'top-right': '右上角',
          'top-left': '左上角',
          'bottom-right': '右下角',
          'bottom-left': '左下角',
          custom: '自定义（拖动设定）',
        },
      },
      doctorNames: {
        node_runtime: '1. Node.js 运行环境',
        native_helpers: '2. 桌面组件文件',
        standalone_settings: '3. 独立配置文件',
        shared_extension_host: '4. 扩展连接文件（可选）',
      },
    },
    en: {
      docTitle: 'Computer Use Win — Settings',
      pageTitle: 'Computer Use',
      subtitle: 'Standalone MCP local settings · Adjust desktop, browser, overlay, and client preferences',
      checkUpdate: 'Check for updates',
      shutdown: 'Stop settings service',
      themeDark: 'Dark',
      themeLight: 'Light',
      themeAria: 'Toggle light or dark theme',
      langToggle: '中文',
      langAria: 'Switch to Chinese',
      saveBarAria: 'Save actions',
      pairTitle: 'Enter one-time pairing code',
      pairHint: 'Paste the one-time pairing code shown in your terminal to connect to the local settings service.',
      pairPlaceholder: 'Paste one-time pairing code',
      pairBtn: 'Connect',
      doctorTitle: 'Environment check',
      doctorChecking: 'Checking…',
      doctorOkAll: 'Checks passed ({total}/{total})',
      doctorEmpty: 'No checks available',
      doctorSummary: '{ok} healthy · {warn} attention · {err} issue(s)',
      doctorCopy: 'Copy diagnostics',
      doctorCopied: 'Diagnostics copied to clipboard.',
      doctorCopyFail: 'Clipboard unavailable; expand raw JSON below to copy manually.',
      doctorRefresh: 'Recheck',
      doctorExpand: 'Expand',
      doctorCollapse: 'Collapse',
      doctorRawSummary: 'View raw redacted JSON',
      statusOk: '✓ Healthy',
      statusWarn: '⚠ Attention',
      statusErr: '✕ Issue',
      secCaps: 'Master switches and browser',
      secCapsTag: 'Restart MCP to apply',
      browserLaneTitle: 'Local browser',
      browserLaneRec: 'Recommended',
      browserLaneNote: 'Use your local browser with your existing sign-ins',
      browserFallbackSummary: 'Cannot install the extension? Remote debugging',
      browserAttachRisk: 'Use only when the browser extension cannot be used. Other programs under your account can access the remote debugging port, and each connection requires browser approval.',
      secWork: 'Work mode and tools',
      secTakeover: 'Takeover indicator and progress overlay',
      secTakeoverTag: 'Applies on save',
      takeoverMoreSummary: 'More appearance and overlay options',
      secHostExtra: 'Client preferences',
      recoveryTitle: 'Allow control to continue after stopping',
      recoveryHint: 'After stopping with Esc or your stop shortcut, send a resume request to a specific instance PID or all stopped instances for this client.',
      resumePidPlaceholder: 'Enter instance PID',
      resumePidBtn: 'Allow PID to continue',
      resumeAllBtn: 'Allow all instances to continue',
      saveBtn: 'Save settings',
      resetBtn: 'Reset control settings',
      tagHot: 'Applies on save',
      tagRestart: 'Restart required',
      syncedText: 'Local settings saved',
      dirtyText: '{n} unsaved change(s)',
      dirtyRestartPill: '{n} require MCP restart',
      dirtyHotPill: 'Applies on save',
      invalidInputSummary: 'Fix invalid input before saving',
      fieldEmptyInt: '"{label}" cannot be empty. Enter an integer between {min} and {max}.',
      fieldInvalidInt: '"{label}" must be an integer between {min} and {max}.',
      corruptRecoveryTitle: 'Settings file is corrupt',
      corruptRecoveryDesc: 'The local settings.json file is corrupt and cannot be loaded. You can back up the original corrupt file and reset to defaults, or repair it manually and reload.',
      corruptRecoverBtn: 'Back up corrupt file and reset to defaults',
      corruptRecovering: 'Backing up and resetting…',
      corruptReloadBtn: 'Reload',
      corruptConfirmText: 'Confirming will copy the exact bytes of the corrupt settings.json to a sibling settings.corrupt-<timestamp>.json backup (never overwriting existing backups), then write clean default settings. If the file was already repaired externally, recovery is aborted without overwriting.',
      corruptConfirmBtn: 'Confirm backup and reset',
      corruptCancelBtn: 'Cancel',
      corruptRecoverDone: 'Backed up corrupt settings to {backup} and reset to defaults. Restart your MCP client to re-enable tools.',
      corruptReloaded: 'Reloaded settings file.',
      recordKey: 'Record',
      recordingKey: 'Press shortcut…',
      clearKey: 'Clear',
      stopShortcutPlaceholder: 'Esc (default)',
      connected: 'Connected to the local settings service.',
      noChanges: 'No changes to save.',
      savedHot: 'Local settings saved. Changes apply without restarting.',
      savedRestart: 'Local settings saved. Restart your MCP client to apply: {keys}.',
      savedHostOnly: 'Client preferences saved.',
      partialMainSavedPrefix: 'Local control settings saved, but client preferences failed to save: ',
      resetDone: 'Control settings reset to defaults.',
      resetDoneRestart: 'Control settings reset to defaults. Restart your MCP client for all changes to take effect.',
      doctorRefreshed: 'Environment check updated.',
      checkingUpdate: 'Checking for updates…',
      updateAvail: 'Update available: v{latest} (current v{cur}). Run: {cmd}, then restart your MCP client.',
      updateLatest: 'Up to date: v{cur} (remote v{latest}).',
      shuttingDown: 'Settings service stopped. You can close this tab.',
      invalidPid: 'Enter a valid positive integer PID.',
      resumedPid: 'Resume request sent to PID {pid}.',
      resumedAll: 'Resume request sent to all stopped instances for this client.',
      keyConflict: 'Overlay lock shortcut must differ from the stop shortcut.',
      extMissingHint: 'Extension connection files not found (optional). Install Computer Use Win Browser Connector to control your local browser.',
      aclResetBtn: 'Reset folder permissions',
      aclResetRunning: 'Resetting…',
      aclResetConfirm: 'Tighten the CUWin data folder so only your account, SYSTEM, and Administrators can access it (removes inherited access for groups like the Codex sandbox, which will no longer be able to read this folder; never modifies parent AppData or profile folders), then recheck.',
      aclResetConfirmUnresolved: 'An unresolved SID was detected—verify it is not an offline domain account first. Confirming will tighten the CUWin data folder so only your account, SYSTEM, and Administrators can access it (removes inherited access for groups like the Codex sandbox, which will no longer be able to read this folder; never modifies parent AppData or profile folders), then recheck.',
      aclResetConfirmBtn: 'Confirm reset',
      aclResetCancelBtn: 'Cancel',
      aclResetDone: 'CUWin data folder permissions tightened and rechecked.',
      httpError: 'Request failed (HTTP {status}).',
      errors: {
        PAIR_CODE_EXPIRED_OR_USED: 'Pairing code expired or already used. Restart the settings service in your terminal to get a new code.',
        INVALID_PAIR_CODE: 'Incorrect pairing code. Check the code in your terminal and try again.',
        UNAUTHORIZED: 'Session unauthorized or expired. Reopen the settings page.',
        FORBIDDEN_HOST: 'Unsupported host address. Open the local URL shown in your terminal.',
        FORBIDDEN_ORIGIN: 'Request origin rejected. Use the local settings page directly.',
        FORBIDDEN_FETCH_SITE: 'Cross-site request rejected. Use the local settings page directly.',
        QUERY_PARAMETERS_NOT_ALLOWED: 'Query parameters are not allowed on this service.',
        STANDALONE_SETTINGS_VERSION_CONFLICT: 'Settings were modified elsewhere. Refresh the page and try again.',
        HOST_PREFERENCE_VERSION_CONFLICT: 'Client preferences were modified elsewhere. Refresh the page and try again.',
        STANDALONE_SETTINGS_LOCK_TIMEOUT: 'Settings file is busy in another process. Try again shortly.',
        INSTALLER_LOCK_TIMEOUT: 'Client configuration is busy in another process. Try again shortly.',
        EXPERIENCE_BUSY: 'Configuration is busy. Try again shortly.',
        STANDALONE_SETTINGS_CORRUPT: 'Local settings file is corrupt or invalid. Use "Back up corrupt file and reset to defaults" below, or repair the file manually and reload.',
        STANDALONE_SETTINGS_UNREADABLE: 'Could not read the local settings file (permission denied, file in use, or I/O error). Check file permissions or locks and try again.',
        STANDALONE_SETTINGS_ALREADY_VALID: 'The local settings file is already valid or no longer exists; nothing was overwritten.',
        STANDALONE_SETTINGS_CONCURRENT_MODIFICATION: 'The local settings file changed on disk since it was read; recovery was aborted to prevent data loss. Review the refreshed state before trying again.',
        STANDALONE_SETTINGS_BACKUP_FAILED: 'Failed to back up the corrupt settings file. Recovery was aborted without modifying the original file.',
        INVALID_EXPECTED_CORRUPT_HASH: 'Invalid settings file digest parameter. Refresh and try again.',
        RECOVERY_ERROR: 'Failed to recover the corrupt settings file. Try again.',
        INVALID_WCU_DATA_DIR: 'Data folder path failed safety checks (symlinks and junctions are not allowed).',
        WCU_DATA_ROOT_ACL_FAILED: 'Data folder failed private NTFS permission verification; write was blocked.',
        STANDALONE_SETTINGS_UNKNOWN_KEY: 'Contains a setting that cannot be changed here.',
        STANDALONE_SETTINGS_INVALID_VALUE: 'One or more setting values are invalid. Check your inputs and try again.',
        STANDALONE_SETTINGS_INVALID_PAYLOAD: 'Submitted settings data is invalid.',
        STANDALONE_SETTINGS_UNSAFE_PATH: 'Settings file path failed safety checks; access was blocked.',
        STANDALONE_SETTINGS_TOO_LARGE: 'Local settings file exceeds the size limit.',
        STANDALONE_SETTINGS_UNAVAILABLE: 'Standalone local settings are unavailable in this mode.',
        INVALID_EXPECTED_VERSION: 'Invalid settings version parameter. Refresh the page and try again.',
        INVALID_HOST_PREFERENCE: 'Invalid client preference parameter.',
        HOST_PREFERENCES_UNAVAILABLE: 'Writable client preferences are unavailable in this session.',
        INVALID_PID: 'Enter a valid positive integer PID.',
        INVALID_RESUME_TARGET: 'Specify an instance PID or choose all stopped instances for this client.',
        STANDALONE_RESUME_UNAVAILABLE: 'Resume requests are unavailable in this mode.',
        NPM_CHECK_FAILED: 'Update check failed. Check your network connection and try again.',
        MISSING_PATCH_OBJECT: 'Missing settings payload.',
        NOT_FOUND: 'Requested endpoint not found.',
        METHOD_NOT_ALLOWED: 'Request method not allowed.',
        INTERNAL_ERROR: 'Internal error in the local settings service. Try again.',
        SETTINGS_ERROR: 'Failed to save settings. Try again.',
        RESET_ERROR: 'Failed to reset control settings. Try again.',
        BODY_TOO_LARGE: 'Request body is too large.',
        UNSUPPORTED_MEDIA_TYPE: 'Unsupported request format.',
        CONFIRMATION_REQUIRED: 'Explicit confirmation is required before resetting folder permissions.',
        STORAGE_REPARSE_POINT_DENIED: 'Refused to modify permissions because a symlink or junction (reparse point) was detected.',
        STORAGE_ACL_DENIED: 'Data folder failed the private NTFS permission check. Inspect ownership and permissions.',
        WCU_ACL_RESET_FAILED: 'Failed to reset CUWin data folder permissions. Check permissions and try again.',
        WCU_ACL_RESET_TIMEOUT: 'Resetting CUWin data folder permissions timed out (exceeded 45 s); this operation is idempotent and never modifies parent folders, so it is safe to retry.',
        WCU_ACL_RESET_OWNER_DENIED: 'Refused to reset permissions because the data folder is not owned by your account or local Administrators.',
        WCU_ACL_RESET_UNSAFE_PATH: 'Refused to reset permissions because the target path is outside the allowed CUWin private data folder boundary.',
        ELOOP: 'Refused to modify permissions because a symlink, junction, or hard link was detected.',
        UNSUPPORTED_FIELD: 'Request contains an unsupported field and was rejected.',
      },
      fields: {
        computerUseEnabled: { label: 'Desktop control', desc: 'Allow operating Windows apps, mouse, and keyboard.' },
        browserEnabled: { label: 'Browser control', desc: 'Use browser controls first on web pages. When off, desktop control can still operate browser windows if enabled.' },
        browserVisible: { label: 'Show dedicated browser window', desc: 'Turn off to run the dedicated browser in the background without showing a window.' },
        browserAttachUser: { label: 'Remote debugging', desc: 'Fallback option: connect to a local browser via its remote debugging port.' },
        desktopTarget: { label: 'Desktop mode', desc: 'Choose whether desktop control runs with low disruption in the background or in the foreground.' },
        toolPreset: { label: 'Tool loading', desc: 'Fewer loaded tools use less model context.' },
        learningMode: { label: 'Task notes', desc: 'Record helpful patterns for apps and websites on request (say “learn this”) or automatically.' },
        preventSleepDuringTasks: { label: 'Keep PC awake during tasks', desc: 'Prevent the PC from sleeping during tasks while still allowing the display to turn off.' },
        indicatorEnabled: { label: 'Edges and banner', desc: 'Glow the screen edges and show a status banner while controlling the mouse and keyboard.' },
        cursorIndicatorEnabled: { label: 'Highlight pointer', desc: 'Show a subtle glowing indicator around the automated pointer.' },
        progressOverlayEnabled: { label: 'Progress overlay', desc: 'Show live task progress in a screen corner. Click through the overlay when locked.' },
        physicalEscOnly: { label: 'Ignore injected Esc', desc: 'Ignore Esc events marked as injected by Windows. Before remote use, set and test another stop shortcut.' },
        privacyCurtainEnabled: { label: 'Password guard & privacy curtain', desc: 'On by default. Turn off (persisted) to stop auto-blocking password fields and raising the privacy curtain on desktop and direct CDP/BiDi browsers (extension-side password guards and Windows UAC remain active).' },
        stopShortcut: { label: 'Stop shortcut', desc: 'Optionally set an extra stop shortcut alongside Esc to stop foreground desktop control.' },
        indicatorText: { label: 'Banner text', desc: 'Leave blank to use the default text for the current client.' },
        indicatorStopHint: { label: 'Show stop key on banner', desc: 'Append the stop key hint to the status banner.' },
        indicatorPosition: { label: 'Banner position', desc: 'Dock the banner at the top or bottom of the screen.' },
        progressOverlayOpacity: { label: 'Overlay opacity (%)', desc: 'Range 40%–100%. Higher values make the overlay more opaque.' },
        progressOverlayPosition: { label: 'Overlay position', desc: 'Default screen corner for the progress overlay.' },
        progressOverlayLocked: { label: 'Lock overlay', desc: 'Click through the overlay when locked.' },
        progressLockShortcut: { label: 'Overlay lock shortcut', desc: 'Optional shortcut to lock or unlock the progress overlay.' },
      },
      enums: {
        desktopTarget: { '': 'Default', quiet: 'Low disruption (recommended)', fast: 'Foreground', hyperv: 'Virtual machine' },
        toolPreset: { full: 'All', lite: 'Essentials', lazy: 'On demand', custom: 'Custom' },
        learningMode: { explicit: 'On request (recommended)', auto: 'Automatic', off: 'Off' },
        indicatorPosition: { top: 'Top', bottom: 'Bottom' },
        progressOverlayPosition: {
          'top-right': 'Top right',
          'top-left': 'Top left',
          'bottom-right': 'Bottom right',
          'bottom-left': 'Bottom left',
          custom: 'Custom (set by dragging)',
        },
      },
      doctorNames: {
        node_runtime: '1. Node.js runtime',
        native_helpers: '2. Desktop helper files',
        standalone_settings: '3. Standalone settings file',
        shared_extension_host: '4. Extension connection files (optional)',
      },
    },
  };

  const ICON_PATHS = {
    computerUseEnabled: ['M3 5h18v12H3z', 'M8 21h8', 'M12 17v4'],
    browserEnabled: ['M3 5h18v14H3z', 'M3 9h18', 'M7 7h.01', 'M10 7h.01'],
    browserVisible: ['M2 12s4-6 10-6 10 6 10 6-4 6-10 6-10-6-10-6z', 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z'],
    browserAttachUser: ['M10 13a5 5 0 0 0 7.07 0l2.12-2.12a5 5 0 0 0-7.07-7.07L10 5.93', 'M14 11a5 5 0 0 0-7.07 0l-2.12 2.12a5 5 0 0 0 7.07 7.07L14 18.07'],
    desktopTarget: ['M4 5h16v11H4z', 'M9 19h6', 'M8 10h8'],
    toolPreset: ['M4 7h7v4H4z', 'M13 7h7v4h-7z', 'M4 13h7v4H4z', 'M13 13h7v4h-7z'],
    learningMode: ['M12 3a6 6 0 0 1 4 10.47V16H8v-2.53A6 6 0 0 1 12 3z', 'M9 19h6'],
    preventSleepDuringTasks: ['M12 3a9 9 0 1 0 9 9 7 7 0 0 1-9-9z'],
    indicatorEnabled: ['M4 5h16v14H4z', 'M7 8h10'],
    cursorIndicatorEnabled: ['M5 3l14 7-6 2-2 6-6-15z'],
    progressOverlayEnabled: ['M12 4h8v7h-8z', 'M4 5h6v14H4z', 'M12 14h8v5h-8z'],
    stopShortcut: ['M6 6h12v12H6z'],
    hostBrowser: ['M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20z', 'M2 12h20', 'M12 2a15 15 0 0 1 0 20', 'M12 2a15 15 0 0 0 0 20'],
  };

  function tr() { return COPY[lang] || COPY.zh; }
  function fmt(str, vars = {}) {
    return String(str || '').replace(/\\{(\\w+)\\}/g, (_, k) => (vars[k] !== undefined ? String(vars[k]) : ''));
  }

  function showStatus(msg, tone) {
    if (!statusEl) return;
    statusEl.textContent = msg;
    const isErr = tone === true || tone === 'err';
    const isOk = tone === 'ok';
    statusEl.className = isErr ? 'wcu-status err' : (isOk ? 'wcu-status ok' : 'wcu-status');
  }

  function makeSvgIcon(iconKey) {
    if (typeof document.createElementNS !== 'function') return null;
    const paths = ICON_PATHS[iconKey] || ICON_PATHS.hostBrowser;
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    for (const d of paths) {
      const p = document.createElementNS(ns, 'path');
      p.setAttribute('d', d);
      svg.appendChild(p);
    }
    return svg;
  }

  function fieldLabel(key) {
    return tr().fields[key]?.label || key;
  }
  function fieldDesc(key) {
    return tr().fields[key]?.desc || '';
  }
  function enumLabel(key, val) {
    const raw = val === null || val === undefined ? '' : String(val);
    return tr().enums[key]?.[raw] || (raw === '' ? (lang === 'en' ? 'Default' : '默认') : raw);
  }
  function displayHarnessLabel() {
    if (lang === 'en' && harnessDisplayName === '独立 MCP') return 'Standalone MCP';
    return harnessDisplayName || harnessNamespace;
  }
  function localizeApiError(data, status) {
    const rawCode = typeof data?.code === 'string'
      ? data.code
      : (typeof data?.error === 'string' && /^[A-Z][A-Z0-9_]+$/.test(data.error) ? data.error : '');
    const map = tr().errors || {};
    if (rawCode === 'CONFIRMATION_REQUIRED') {
      const serverMsg = lang === 'en' ? (data?.messageEn || data?.message) : (data?.message || data?.messageEn);
      if (typeof serverMsg === 'string' && serverMsg.trim()) return serverMsg.trim();
    }
    if (rawCode && map[rawCode]) {
      if (rawCode === 'STANDALONE_SETTINGS_INVALID_VALUE' && String(data?.error || '').includes('progressLockShortcut must differ from stopShortcut')) {
        return tr().keyConflict;
      }
      return map[rawCode];
    }
    if (status === 413 && map.BODY_TOO_LARGE) return map.BODY_TOO_LARGE;
    if (status === 415 && map.UNSUPPORTED_MEDIA_TYPE) return map.UNSUPPORTED_MEDIA_TYPE;
    return data?.error || fmt(tr().httpError || 'HTTP {status}', { status });
  }

  async function api(method, url, body) {
    const headers = {};
    if (sessionToken) headers['X-WCU-Token'] = sessionToken;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(url, {
      method,
      headers,
      credentials: 'omit',
      cache: 'no-store',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(localizeApiError(data, res.status));
      err.status = res.status;
      err.code = typeof data?.code === 'string' ? data.code : undefined;
      err.data = data;
      throw err;
    }
    return data;
  }

  function formatShortcutFromEvent(ev) {
    if (!ev) return '';
    const key = String(ev.key || '');
    if (['Control', 'Shift', 'Alt', 'Meta', 'OS', 'Escape', 'Tab', 'Process'].includes(key)) return '';
    const mods = [];
    if (ev.ctrlKey) mods.push('Ctrl');
    if (ev.altKey) mods.push('Alt');
    if (ev.shiftKey) mods.push('Shift');
    if (ev.metaKey) mods.push('Win');
    const code = String(ev.code || '');
    let main = '';
    if (/^F(?:[1-9]|1[0-9]|2[0-4])$/.test(code)) main = code;
    else if (/^Key([A-Z])$/.test(code)) main = code.slice(3);
    else if (/^Digit([0-9])$/.test(code)) main = code.slice(5);
    else if (['Pause', 'ScrollLock', 'Insert', 'Home', 'End', 'PageUp', 'PageDown', 'Space'].includes(code)) main = code;
    else if (key.length === 1 && /[a-zA-Z0-9]/.test(key)) main = key.toUpperCase();
    if (!main) return '';
    if (mods.length === 0 && !/^F(?:[1-9]|1[0-9]|2[0-4])$/.test(main) && !['Pause', 'ScrollLock'].includes(main)) return '';
    return [...mods, main].join('+');
  }

  function parseStrictIntegerField(rawValue, meta) {
    const trimmed = String(rawValue ?? '').trim();
    if (!trimmed) return { ok: false, reason: 'empty' };
    if (!/^[+-]?\\d+$/.test(trimmed)) return { ok: false, reason: 'not_integer' };
    const num = Number(trimmed);
    if (!Number.isSafeInteger(num)) return { ok: false, reason: 'not_integer' };
    if ((typeof meta?.min === 'number' && num < meta.min) || (typeof meta?.max === 'number' && num > meta.max)) {
      return { ok: false, reason: 'out_of_range' };
    }
    return { ok: true, value: num };
  }

  function applyControlValue(ctrl, key, meta, val) {
    if (!ctrl || !meta) return;
    if (meta.type === 'boolean') {
      ctrl.checked = Boolean(val);
    } else if (meta.type === 'enum') {
      const targetVal = (val === null || val === undefined) ? '' : String(val);
      ctrl.value = targetVal;
      if (Array.isArray(ctrl.children)) {
        for (const child of ctrl.children) {
          if (child?.tagName === 'OPTION') child.selected = child.value === targetVal;
        }
      }
    } else if (meta.type === 'integer') {
      const strVal = (val === undefined || val === null) ? String(meta.default) : String(val);
      ctrl.value = strVal;
      const rangeEl = $('f-' + key + '-range');
      if (rangeEl) {
        const parsed = parseStrictIntegerField(strVal, meta);
        if (parsed.ok) rangeEl.value = String(parsed.value);
      }
    } else if (key === 'indicatorText') {
      const brandedDef = defaultIndicatorTexts?.[lang] || '';
      const hasCustom = Object.hasOwn(savedSettings, 'indicatorText') && String(savedSettings.indicatorText || '').trim().length > 0;
      ctrl.placeholder = brandedDef || String(val ?? '');
      ctrl.value = hasCustom ? String(val ?? '') : (brandedDef || String(val ?? ''));
    } else {
      ctrl.value = String(val ?? '');
    }
  }

  function readControlDomSnapshotValue(el, meta) {
    if (!el || !meta) return undefined;
    if (meta.type === 'boolean') return Boolean(el.checked);
    return String(el.value ?? '');
  }

  function captureFormDomSnapshot() {
    const main = {};
    for (const key of [...hotKeys, ...restartKeys]) {
      const el = $('f-' + key);
      const meta = fieldMeta[key];
      if (!el || !meta) continue;
      main[key] = readControlDomSnapshotValue(el, meta);
    }
    const host = {};
    if (hostPrefs && Array.isArray(hostPrefs.items)) {
      for (const item of hostPrefs.items) {
        const el = $('hp-' + item.id);
        if (!el) continue;
        host[item.id] = Boolean(el.checked);
      }
    }
    return { main, host };
  }

  function syncFormFromEffective(values, submitSnapshot = null) {
    if (!values || typeof values !== 'object') return;
    for (const key of [...hotKeys, ...restartKeys]) {
      const el = $('f-' + key);
      const meta = fieldMeta[key];
      if (!el || !meta) continue;
      if (submitSnapshot && Object.hasOwn(submitSnapshot.main, key)) {
        const currentDomVal = readControlDomSnapshotValue(el, meta);
        if (currentDomVal !== submitSnapshot.main[key]) continue;
      }
      applyControlValue(el, key, meta, values[key]);
    }
  }

  function buildControl(key, meta, val) {
    let ctrl;
    if (meta.type === 'boolean') {
      ctrl = document.createElement('input');
      ctrl.type = 'checkbox';
      ctrl.setAttribute('role', 'switch');
    } else if (meta.type === 'enum') {
      ctrl = document.createElement('select');
      ctrl.className = 'wcu-select';
      if (meta.nullable) {
        const emptyOpt = document.createElement('option');
        emptyOpt.value = '';
        emptyOpt.textContent = enumLabel(key, '');
        if (val === null || val === undefined || val === '') emptyOpt.selected = true;
        ctrl.appendChild(emptyOpt);
      }
      for (const v of meta.values) {
        const opt = document.createElement('option');
        opt.value = v;
        opt.textContent = enumLabel(key, v);
        if (val === v) opt.selected = true;
        ctrl.appendChild(opt);
      }
    } else if (meta.type === 'integer') {
      ctrl = document.createElement('input');
      ctrl.type = 'number';
      ctrl.className = 'wcu-input';
      ctrl.min = String(meta.min);
      ctrl.max = String(meta.max);
    } else {
      ctrl = document.createElement('input');
      ctrl.type = 'text';
      ctrl.className = 'wcu-input';
      if (meta.maxLength) ctrl.maxLength = meta.maxLength;
    }
    applyControlValue(ctrl, key, meta, val);
    ctrl.id = 'f-' + key;
    ctrl.dataset.key = key;
    ctrl.addEventListener('change', () => {
      updateDirtyBar();
    });
    if (meta.type === 'string' || meta.type === 'shortcut' || meta.type === 'integer') {
      ctrl.addEventListener('input', () => {
        updateDirtyBar();
      });
    }
    return ctrl;
  }

  function buildFieldErrorEl(key) {
    const errEl = document.createElement('p');
    errEl.id = 'err-' + key;
    errEl.className = 'wcu-field-error hidden';
    errEl.setAttribute('role', 'alert');
    return errEl;
  }

  function buildShortcutRow(key, ctrl) {
    const row = document.createElement('div');
    row.className = 'wcu-shortcut-row';
    const defaultPh = key === 'stopShortcut' ? tr().stopShortcutPlaceholder : 'Ctrl+Alt+P';
    ctrl.placeholder = defaultPh;
    row.appendChild(ctrl);
    const recBtn = document.createElement('button');
    recBtn.type = 'button';
    recBtn.className = 'wcu-btn wcu-btn-sm';
    recBtn.textContent = tr().recordKey;
    recBtn.addEventListener('click', () => {
      ctrl.dataset.recording = 'true';
      ctrl.placeholder = tr().recordingKey;
      ctrl.focus?.();
    });
    const clrBtn = document.createElement('button');
    clrBtn.type = 'button';
    clrBtn.className = 'wcu-btn wcu-btn-sm wcu-btn-ghost';
    clrBtn.textContent = tr().clearKey;
    clrBtn.addEventListener('click', () => {
      ctrl.value = '';
      delete ctrl.dataset.recording;
      ctrl.placeholder = defaultPh;
      updateDirtyBar();
    });
    ctrl.addEventListener('keydown', ev => {
      if (ctrl.dataset.recording !== 'true') return;
      if (ev.key === 'Escape') {
        ev.preventDefault?.();
        delete ctrl.dataset.recording;
        ctrl.placeholder = defaultPh;
        return;
      }
      const combo = formatShortcutFromEvent(ev);
      if (combo) {
        ev.preventDefault?.();
        ctrl.value = combo;
        delete ctrl.dataset.recording;
        ctrl.placeholder = defaultPh;
        updateDirtyBar();
      }
    });
    ctrl.addEventListener('blur', () => {
      delete ctrl.dataset.recording;
      ctrl.placeholder = defaultPh;
    });
    row.appendChild(recBtn);
    row.appendChild(clrBtn);
    return row;
  }

  function buildTile(key, values, showApplyTag = true) {
    const meta = fieldMeta[key];
    if (!meta) return null;
    const tile = document.createElement('div');
    tile.className = 'wcu-tile';

    const art = document.createElement('div');
    art.className = 'wcu-tile-art';
    const svg = makeSvgIcon(key);
    if (svg) art.appendChild(svg);
    tile.appendChild(art);

    const main = document.createElement('div');
    main.className = 'wcu-tile-main';

    const head = document.createElement('div');
    head.className = 'wcu-tile-head';
    const labelWrap = document.createElement('div');
    labelWrap.className = 'wcu-tile-label-wrap';
    const label = document.createElement('label');
    label.className = 'wcu-tile-label';
    label.setAttribute('for', 'f-' + key);
    label.textContent = fieldLabel(key);
    labelWrap.appendChild(label);

    if (showApplyTag) {
      const tag = document.createElement('span');
      tag.className = meta.apply === 'hot' ? 'wcu-tag wcu-tag-ok' : 'wcu-tag';
      tag.textContent = meta.apply === 'hot' ? tr().tagHot : tr().tagRestart;
      labelWrap.appendChild(tag);
    }

    head.appendChild(labelWrap);
    const ctrl = buildControl(key, meta, values[key]);

    if (meta.type === 'boolean') {
      head.appendChild(ctrl);
      main.appendChild(head);
    } else if (meta.type === 'shortcut') {
      main.appendChild(head);
      main.appendChild(buildShortcutRow(key, ctrl));
    } else {
      main.appendChild(head);
      main.appendChild(ctrl);
    }
    if (meta.type === 'integer') {
      main.appendChild(buildFieldErrorEl(key));
    }

    const descText = fieldDesc(key);
    if (descText) {
      const desc = document.createElement('p');
      desc.className = 'wcu-tile-desc';
      desc.textContent = descText;
      main.appendChild(desc);
    }
    tile.appendChild(main);
    return tile;
  }

  function buildDetailField(key, values) {
    const meta = fieldMeta[key];
    if (!meta) return null;
    const ctrl = buildControl(key, meta, values[key]);
    if (meta.type === 'boolean') {
      const wrap = document.createElement('div');
      wrap.className = 'wcu-field-row';
      const top = document.createElement('div');
      top.className = 'wcu-field-row-inline';
      const label = document.createElement('label');
      label.setAttribute('for', 'f-' + key);
      label.textContent = fieldLabel(key);
      top.appendChild(label);
      top.appendChild(ctrl);
      wrap.appendChild(top);
      const descText = fieldDesc(key);
      if (descText) {
        const desc = document.createElement('p');
        desc.className = 'wcu-tile-desc';
        desc.textContent = descText;
        wrap.appendChild(desc);
      }
      return wrap;
    }
    const wrap = document.createElement('div');
    wrap.className = 'wcu-field-row';
    const label = document.createElement('label');
    label.setAttribute('for', 'f-' + key);
    label.textContent = fieldLabel(key);
    wrap.appendChild(label);

    if (key === 'progressOverlayOpacity' && meta.type === 'integer') {
      const row = document.createElement('div');
      row.className = 'wcu-opacity-row';
      const range = document.createElement('input');
      range.type = 'range';
      range.id = 'f-' + key + '-range';
      range.min = String(meta.min);
      range.max = String(meta.max);
      const initialParsed = parseStrictIntegerField(ctrl.value, meta);
      range.value = initialParsed.ok ? String(initialParsed.value) : String(meta.default);
      range.addEventListener('input', () => {
        ctrl.value = range.value;
        updateDirtyBar();
      });
      ctrl.addEventListener('input', () => {
        const parsed = parseStrictIntegerField(ctrl.value, meta);
        if (parsed.ok) range.value = String(parsed.value);
      });
      row.appendChild(range);
      row.appendChild(ctrl);
      wrap.appendChild(row);
    } else if (meta.type === 'shortcut') {
      wrap.appendChild(buildShortcutRow(key, ctrl));
    } else {
      wrap.appendChild(ctrl);
    }
    if (meta.type === 'integer') {
      wrap.appendChild(buildFieldErrorEl(key));
    }

    const descText = fieldDesc(key);
    if (descText) {
      const desc = document.createElement('p');
      desc.className = 'wcu-tile-desc';
      desc.textContent = descText;
      wrap.appendChild(desc);
    }
    return wrap;
  }

  function renderHostPreferences(overrideValues = null) {
    const slots = {
      browser: $('host-pref-browser'),
      work: $('host-pref-work'),
      extra: $('host-pref-extra'),
    };
    const extraSec = $('sec-host-extra');
    for (const el of Object.values(slots)) {
      if (el) { el.textContent = ''; el.classList.add('hidden'); }
    }
    if (extraSec) extraSec.classList.add('hidden');
    if (!hostPrefs || !Array.isArray(hostPrefs.items) || hostPrefs.items.length === 0) return;

    for (const item of hostPrefs.items) {
      const bucket = item.section === 'browser' ? slots.browser : (item.section === 'work' ? slots.work : slots.extra);
      if (!bucket) continue;
      bucket.classList.remove('hidden');
      if (bucket === slots.extra && extraSec) extraSec.classList.remove('hidden');

      const card = document.createElement('div');
      card.className = 'wcu-host-card';
      const checked = overrideValues && Object.hasOwn(overrideValues, item.id)
        ? Boolean(overrideValues[item.id])
        : Boolean(hostLoadedValues[item.id]);
      card.dataset.checked = checked ? 'true' : 'false';

      const art = document.createElement('div');
      art.className = 'wcu-tile-art';
      const svg = makeSvgIcon('hostBrowser');
      if (svg) art.appendChild(svg);
      card.appendChild(art);

      const main = document.createElement('div');
      main.className = 'wcu-tile-main';

      const head = document.createElement('div');
      head.className = 'wcu-tile-head';

      const labelWrap = document.createElement('div');
      labelWrap.className = 'wcu-tile-label-wrap';
      const label = document.createElement('label');
      label.className = 'wcu-tile-label';
      label.setAttribute('for', 'hp-' + item.id);
      label.textContent = (lang === 'en' && item.labelEn) ? item.labelEn : item.label;
      labelWrap.appendChild(label);

      const badgeText = (lang === 'en' && item.badgeEn) ? item.badgeEn : item.badge;
      if (badgeText) {
        const badge = document.createElement('span');
        badge.className = 'wcu-tag wcu-tag-accent';
        badge.textContent = badgeText;
        labelWrap.appendChild(badge);
      }

      const toggle = document.createElement('input');
      toggle.type = 'checkbox';
      toggle.setAttribute('role', 'switch');
      toggle.id = 'hp-' + item.id;
      toggle.dataset.hostKey = item.id;
      toggle.checked = checked;
      toggle.addEventListener('change', () => {
        card.dataset.checked = toggle.checked ? 'true' : 'false';
        updateDirtyBar();
      });

      head.appendChild(labelWrap);
      head.appendChild(toggle);
      main.appendChild(head);

      const descText = (lang === 'en' && item.descriptionEn) ? item.descriptionEn : item.description;
      if (descText) {
        const p = document.createElement('p');
        p.className = 'wcu-tile-desc';
        p.textContent = descText;
        main.appendChild(p);
      }
      card.appendChild(main);
      bucket.appendChild(card);
    }
  }

  function renderLegacyFallback(container, keys, values) {
    if (!container) return;
    container.textContent = '';
    for (const key of keys) {
      const meta = fieldMeta[key];
      if (!meta) continue;
      const wrap = document.createElement('div');
      wrap.className = 'wcu-field-row';
      const label = document.createElement('label');
      label.setAttribute('for', 'f-' + key);
      label.textContent = fieldLabel(key);
      const ctrl = buildControl(key, meta, values[key]);
      wrap.appendChild(label);
      wrap.appendChild(ctrl);
      if (meta.type === 'integer') wrap.appendChild(buildFieldErrorEl(key));
      container.appendChild(wrap);
    }
  }

  function renderAllFields(values) {
    if (!richLayout) {
      renderLegacyFallback($('hot-fields'), hotKeys, values);
      renderLegacyFallback($('restart-fields'), restartKeys, values);
      return;
    }
    const capsGrid = $('sec-caps-grid');
    const fallbackBox = $('sec-browser-fallback');
    const workGrid = $('sec-work-grid');
    const takeoverMain = $('sec-takeover-main');
    const takeoverMore = $('sec-takeover-more');
    for (const box of [capsGrid, fallbackBox, workGrid, takeoverMain, takeoverMore]) {
      if (box) box.textContent = '';
    }

    const capsKeys = ['computerUseEnabled', 'browserEnabled', 'browserVisible'];
    const workKeys = ['desktopTarget', 'toolPreset', 'learningMode', 'preventSleepDuringTasks'];
    const takeoverMainKeys = ['indicatorEnabled', 'cursorIndicatorEnabled', 'progressOverlayEnabled', 'stopShortcut'];
    const takeoverMoreKeys = ['indicatorText', 'physicalEscOnly', 'privacyCurtainEnabled', 'indicatorStopHint', 'indicatorPosition', 'progressOverlayOpacity', 'progressOverlayPosition', 'progressOverlayLocked', 'progressLockShortcut'];
    const placed = new Set([...capsKeys, 'browserAttachUser', ...workKeys, ...takeoverMainKeys, ...takeoverMoreKeys]);

    for (const k of capsKeys) {
      const tile = buildTile(k, values, false);
      if (tile) {
        if (k === 'browserVisible') tile.className = 'wcu-tile wcu-tile-wide';
        capsGrid.appendChild(tile);
      }
    }
    if (fieldMeta.browserAttachUser) {
      const tile = buildTile('browserAttachUser', values, true);
      if (tile) {
        tile.className = 'wcu-tile wcu-tile-wide';
        fallbackBox.appendChild(tile);
      }
      const risk = document.createElement('p');
      risk.className = 'wcu-risk-note';
      risk.textContent = tr().browserAttachRisk;
      fallbackBox.appendChild(risk);
    }
    for (const k of workKeys) {
      const tile = buildTile(k, values, true);
      if (tile) workGrid.appendChild(tile);
    }
    for (const k of takeoverMainKeys) {
      const tile = buildTile(k, values, false);
      if (tile) takeoverMain.appendChild(tile);
    }
    for (const k of takeoverMoreKeys) {
      const row = buildDetailField(k, values);
      if (row) takeoverMore.appendChild(row);
    }
    // Render any future allowlisted keys gracefully so nothing is ever hidden.
    for (const k of [...hotKeys, ...restartKeys]) {
      if (!placed.has(k)) {
        const row = buildDetailField(k, values);
        if (row) takeoverMore.appendChild(row);
      }
    }
    renderHostPreferences();
  }

  function validateFormInputs() {
    const errors = [];
    for (const key of [...hotKeys, ...restartKeys]) {
      const el = $('f-' + key);
      const meta = fieldMeta[key];
      if (!el || !meta) continue;
      if (meta.type === 'integer') {
        const parsed = parseStrictIntegerField(el.value, meta);
        if (!parsed.ok) {
          const tpl = parsed.reason === 'empty' ? tr().fieldEmptyInt : tr().fieldInvalidInt;
          const message = fmt(tpl, { label: fieldLabel(key), min: meta.min, max: meta.max });
          errors.push({ key, reason: parsed.reason, message, el });
        }
      }
    }
    return errors;
  }

  function syncFieldValidationUi(errors) {
    const byKey = new Map((errors || []).map(e => [e.key, e]));
    for (const key of [...hotKeys, ...restartKeys]) {
      const meta = fieldMeta[key];
      if (!meta || meta.type !== 'integer') continue;
      const el = $('f-' + key);
      const errEl = $('err-' + key);
      const err = byKey.get(key);
      if (err) {
        el?.setAttribute?.('aria-invalid', 'true');
        if (errEl) {
          errEl.textContent = err.message;
          errEl.classList?.remove('hidden');
        }
      } else {
        el?.removeAttribute?.('aria-invalid');
        if (errEl) {
          errEl.textContent = '';
          errEl.classList?.add('hidden');
        }
      }
    }
  }

  function readCurrentValues() {
    const out = { ...loadedValues };
    for (const key of [...hotKeys, ...restartKeys]) {
      const el = $('f-' + key);
      const meta = fieldMeta[key];
      if (!el || !meta) continue;
      if (meta.type === 'boolean') out[key] = Boolean(el.checked);
      else if (meta.type === 'integer') {
        const parsed = parseStrictIntegerField(el.value, meta);
        out[key] = parsed.ok ? parsed.value : el.value;
      } else if (meta.type === 'enum' && meta.nullable && el.value === '') out[key] = null;
      else out[key] = el.value;
    }
    return out;
  }

  function collectPatch() {
    const patch = {};
    for (const key of [...hotKeys, ...restartKeys]) {
      const el = $('f-' + key);
      const meta = fieldMeta[key];
      if (!el || !meta) continue;
      let nextVal;
      if (meta.type === 'boolean') nextVal = Boolean(el.checked);
      else if (meta.type === 'integer') {
        const parsed = parseStrictIntegerField(el.value, meta);
        if (!parsed.ok) continue;
        nextVal = parsed.value;
      } else if (meta.type === 'enum' && meta.nullable && el.value === '') nextVal = null;
      else nextVal = el.value;
      if (key === 'indicatorText') {
        const trimmed = String(nextVal ?? '').trim();
        const isDefVal = !trimmed || (defaultIndicatorTexts && (trimmed === defaultIndicatorTexts.zh || trimmed === defaultIndicatorTexts.en));
        const hadCustom = Object.hasOwn(savedSettings, 'indicatorText') && String(savedSettings.indicatorText || '').trim().length > 0;
        if (isDefVal) {
          if (hadCustom) patch[key] = null;
          continue;
        }
        if (trimmed !== String(savedSettings.indicatorText ?? '').trim()) patch[key] = trimmed;
        continue;
      }
      const prevVal = loadedValues[key] === undefined ? null : loadedValues[key];
      if (nextVal !== prevVal) patch[key] = nextVal;
    }
    return patch;
  }

  function collectHostPatch() {
    const patch = {};
    if (!hostPrefs || !Array.isArray(hostPrefs.items)) return patch;
    for (const item of hostPrefs.items) {
      const el = $('hp-' + item.id);
      if (!el) continue;
      const nextVal = Boolean(el.checked);
      const prevVal = Boolean(hostLoadedValues[item.id]);
      if (nextVal !== prevVal) patch[item.id] = nextVal;
    }
    return patch;
  }

  function updateDirtyBar() {
    const validationErrors = validateFormInputs();
    syncFieldValidationUi(validationErrors);
    const summary = $('dirty-summary');
    const pill = $('dirty-restart-pill');
    const saveBtn = $('btn-save');
    if (!summary) return;
    if (validationErrors.length > 0) {
      summary.textContent = tr().invalidInputSummary;
      summary.dataset.dirty = 'true';
      if (pill) pill.classList.add('hidden');
      if (saveBtn) saveBtn.className = 'wcu-btn wcu-btn-accent';
      return;
    }
    const patch = collectPatch();
    const hostPatch = collectHostPatch();
    const keys = Object.keys(patch);
    const hostKeysChanged = Object.keys(hostPatch);
    const total = keys.length + hostKeysChanged.length;
    const restartCount = keys.filter(k => restartKeys.includes(k)).length;
    if (total === 0) {
      summary.textContent = fmt(tr().syncedText, { v: currentVersion });
      summary.dataset.dirty = 'false';
      if (pill) pill.classList.add('hidden');
      if (saveBtn) saveBtn.className = 'wcu-btn wcu-btn-primary';
    } else {
      summary.textContent = fmt(tr().dirtyText, { n: total });
      summary.dataset.dirty = 'true';
      if (pill) {
        pill.classList.remove('hidden');
        if (restartCount > 0) {
          pill.className = 'wcu-tag wcu-tag-warn';
          pill.textContent = fmt(tr().dirtyRestartPill, { n: restartCount });
        } else {
          pill.className = 'wcu-tag wcu-tag-ok';
          pill.textContent = tr().dirtyHotPill;
        }
      }
      if (saveBtn) saveBtn.className = 'wcu-btn wcu-btn-accent';
    }
  }

  function describeDoctorCheck(c) {
    if (c.id === 'node_runtime') {
      const ver = c.version ? ('v' + String(c.version).replace(/^v/i, '')) : '';
      const req = c.required || '>=22';
      const errSuffix = c.error ? (lang === 'en' ? (' (' + c.error + ')') : ('（' + c.error + '）')) : '';
      if (c.ok && !c.error) {
        return lang === 'en'
          ? ('Node.js ' + (ver || 'version unknown') + ' · meets requirement (' + req + ')')
          : ('Node.js ' + (ver || '版本未知') + ' · 满足要求（' + req + '）');
      }
      return lang === 'en'
        ? ('Node.js ' + (ver || 'version unknown') + ' · below required version (' + req + '); please upgrade Node.js' + errSuffix)
        : ('Node.js ' + (ver || '版本未知') + ' · 低于要求（需要 ' + req + '），请升级 Node.js' + errSuffix);
    }
    if (c.id === 'native_helpers') {
      const present = Number.isFinite(Number(c.presentCount)) ? Number(c.presentCount) : 0;
      const expected = Number.isFinite(Number(c.expectedCount)) ? Number(c.expectedCount) : 0;
      const missing = Math.max(0, expected - present);
      if (c.ok && !c.error) {
        return lang === 'en'
          ? ('Found ' + present + '/' + expected + ' desktop helper files, all present (UIA, OCR, Clipboard, Takeover)')
          : ('找到 ' + present + '/' + expected + ' 个桌面组件文件，全部齐全（UIA / OCR / 剪贴板 / 接管提示）');
      }
      if (missing > 0) {
        return lang === 'en'
          ? ('Found ' + present + '/' + expected + ' desktop helper files, missing ' + missing + ' (UIA, OCR, Clipboard, Takeover)' + (c.error ? (': ' + c.error) : '. Reinstall to restore missing files.'))
          : ('找到 ' + present + '/' + expected + ' 个桌面组件文件，缺少 ' + missing + ' 个（UIA / OCR / 剪贴板 / 接管提示）' + (c.error ? ('：' + c.error) : '，请重新安装以补齐组件。'));
      }
      return lang === 'en'
        ? ('Found ' + present + '/' + expected + ' desktop helper files; helper check failed' + (c.error ? (': ' + c.error) : ''))
        : ('找到 ' + present + '/' + expected + ' 个桌面组件文件，桌面组件检查未通过' + (c.error ? ('：' + c.error) : ''));
    }
    if (c.id === 'standalone_settings') {
      if (!c.ok || c.error) {
        return lang === 'en'
          ? (displayHarnessLabel() + ' · failed to read settings file' + (c.error ? (': ' + c.error) : ''))
          : (displayHarnessLabel() + ' · 读取配置文件失败' + (c.error ? ('：' + c.error) : ''));
      }
      return lang === 'en'
        ? (displayHarnessLabel() + ' · ' + (c.exists ? 'using saved settings' : 'using default settings'))
        : (displayHarnessLabel() + ' · ' + (c.exists ? '使用已保存设置' : '使用默认设置'));
    }
    if (c.id === 'shared_extension_host') {
      if (c.code === 'STORAGE_REPARSE_POINT_DENIED') {
        const target = c.ruleHint && c.ruleHint.target ? c.ruleHint.target : 'root';
        return lang === 'en'
          ? ('Browser bridge registration (com.dsh.computer_use) blocked: symlink or junction (reparse point) detected on ' + target + '. Use a real private NTFS folder (see README [WCU-ACL]; existing folder permissions are never auto-modified without confirmation, and parent AppData or profile folders are never modified).')
          : ('浏览器桥接注册（com.dsh.computer_use）被阻止：检测到 ' + target + ' 为符号链接或目录联接（Reparse Point），请改用真实私有 NTFS 目录（详见 README [WCU-ACL]；未经确认不会自动修改已有目录权限，绝不修改父目录 AppData 或用户目录权限）。');
      }
      if (c.code === 'STORAGE_ACL_CHECK_FAILED') {
        return lang === 'en'
          ? ('Private NTFS permission check for the extension data folder could not complete (' + (c.error || 'timed out or failed') + '). Inspect with icacls in PowerShell/cmd or retry; see README [WCU-ACL].')
          : ('扩展数据目录的私有 NTFS 权限检查未能完成（' + (c.error || '执行超时或出错') + '），请在 PowerShell/cmd 中用 icacls 核对或重试，详见 README [WCU-ACL]。');
      }
      if (c.code === 'STORAGE_ACL_DENIED') {
        const hint = c.ruleHint && typeof c.ruleHint === 'object' ? c.ruleHint : null;
        const formatAclPrincipal = (h) => {
          const p = (h && h.principal) || '';
          if ((h && h.unresolvedSid) || p === 'unresolved SID') {
            return lang === 'en'
              ? 'an unresolved account SID (may be a deleted or offline domain account; inspect with icacls first)'
              : '未解析的账户 SID（可能是已删除或离线域账户，请先用 icacls 核验）';
          }
          if (p === 'local group: CodexSandboxUsers') return lang === 'en' ? 'local group CodexSandboxUsers' : '本地组 CodexSandboxUsers';
          if (p === 'local group SID') return lang === 'en' ? 'a local security group (check with icacls)' : '本机安全组（请用 icacls 核对）';
          if (p === 'account SID') return lang === 'en' ? 'another Windows account or group (check with icacls)' : '其他本机账户或用户组（请用 icacls 核对）';
          return p || (lang === 'en' ? 'untrusted principal' : '非受信任主体');
        };
        if (hint && hint.kind === 'allow_rule') {
          const p = hint.principal || '';
          const principalText = formatAclPrincipal(hint);
          const target = hint.target || 'root';
          const rightsPart = hint.rights ? (lang === 'en' ? (' (' + hint.rights + ')') : ('（权限：' + hint.rights + '）')) : '';
          const srcZh = hint.ruleSource === 'inherited' ? '继承' : '显式';
          const isLocalGroup = !hint.unresolvedSid && (p === 'local group: CodexSandboxUsers' || p === 'local group SID');
          if (lang === 'en') {
            return 'Browser bridge registration (com.dsh.computer_use) blocked by private NTFS permission check: '
              + (hint.ruleSource || 'inherited') + ' Allow rule on ' + target + ' for ' + principalText + rightsPart
              + (isLocalGroup
                ? '. Confirm "Reset folder permissions" below, or manually remove this grant on the CUWin data folder only (existing folder permissions are never auto-modified without confirmation, and parent AppData or profile folders are never modified; see README [WCU-ACL]).'
                : '. Inspect with icacls in PowerShell/cmd, or confirm "Reset folder permissions" below (existing folder permissions are never auto-modified without confirmation, and parent AppData or profile folders are never modified; see README [WCU-ACL]).');
          }
          return '浏览器桥接注册（com.dsh.computer_use）因私有 NTFS 目录权限检查被阻止：检测到 ' + target + ' 存在' + srcZh + ' Allow 规则（' + principalText + rightsPart + '）。'
            + (isLocalGroup
              ? '可在确认后点击「重设数据目录权限」，或仅对 CUWin 数据目录手工移除该授权（未经确认不会自动修改已有目录权限，绝不修改父目录 AppData 或用户目录权限；详见 README [WCU-ACL]）。'
              : '可在 PowerShell/cmd 中运行 icacls 核对，或在确认后点击「重设数据目录权限」（未经确认不会自动修改已有目录权限，绝不修改父目录 AppData 或用户目录权限；详见 README [WCU-ACL]）。');
        }
        if (hint && hint.kind === 'owner') {
          const target = hint.target || 'root';
          const ownerText = (hint.principal || hint.unresolvedSid) ? formatAclPrincipal(hint) : '';
          if (lang === 'en') {
            return 'Browser bridge registration (com.dsh.computer_use) blocked: untrusted owner'
              + (ownerText ? (' (' + ownerText + ')') : '')
              + ' on ' + target
              + '. The CUWin data folder must be owned by your account or local Administrators; inspect ownership with icacls or move to a private NTFS folder (existing folder permissions are never auto-modified without confirmation, and parent AppData or profile folders are never modified; see README [WCU-ACL]).';
          }
          return '浏览器桥接注册（com.dsh.computer_use）被阻止：' + target + ' 的所有者不受信任'
            + (ownerText ? ('（' + ownerText + '）') : '')
            + '，CUWin 数据目录须归属当前账户或本机管理员；请在 PowerShell/cmd 中使用 icacls 核对归属或改用私有 NTFS 目录（未经确认不会自动修改已有目录权限，绝不修改父目录 AppData 或用户目录权限；详见 README [WCU-ACL]）。';
        }
        return lang === 'en'
          ? ('Browser bridge registration (com.dsh.computer_use) blocked by private NTFS ACL check: ' + (c.error || 'see README [WCU-ACL]') + ' (existing folder permissions are never auto-modified without confirmation, and parent AppData or profile folders are never modified).')
          : ('浏览器桥接注册（com.dsh.computer_use）因私有 NTFS 目录权限检查被阻止，可在 PowerShell/cmd 中用 icacls 检查，或在确认后点击「重设数据目录权限」（未经确认不会自动修改已有目录权限，绝不修改父目录 AppData 或用户目录权限；详见 README [WCU-ACL]）。');
      }
      if (c.error) {
        return lang === 'en'
          ? ('Failed to check extension connection files (optional): ' + c.error)
          : ('检查扩展连接文件时出错（可选）：' + c.error);
      }
      if (c.ok) {
        return lang === 'en'
          ? 'Extension connection files found (optional)'
          : '已找到扩展连接文件（可选）';
      }
      return tr().extMissingHint;
    }
    return c.error || c.status || (c.ok
      ? (lang === 'en' ? 'Check passed' : '检查正常')
      : (lang === 'en' ? 'Check failed' : '检查未通过'));
  }

  function syncDoctorToggleUi() {
    const list = $('doctor-list');
    const rawWrap = $('doctor-raw-wrap');
    const toggleBtn = $('btn-toggle-doctor');
    if (doctorExpanded) {
      list?.classList?.remove('hidden');
      rawWrap?.classList?.remove('hidden');
    } else {
      list?.classList?.add('hidden');
      rawWrap?.classList?.add('hidden');
    }
    if (toggleBtn) {
      toggleBtn.textContent = doctorExpanded ? tr().doctorCollapse : tr().doctorExpand;
      toggleBtn.setAttribute?.('aria-expanded', doctorExpanded ? 'true' : 'false');
    }
  }

  async function resetStorageAcl() {
    if (aclResetBusy) return;
    aclResetBusy = true;
    if (lastDoctor) renderDoctor(lastDoctor);
    try {
      const res = await api('POST', '/api/doctor/reset-storage-acl', { confirmed: true });
      aclResetBusy = false;
      aclConfirmOpen = false;
      if (res?.doctor) renderDoctor(res.doctor);
      else if (lastDoctor) renderDoctor(lastDoctor);
      if (res && res.ok === false) {
        const msg = lang === 'en'
          ? (res.messageEn || res.message || localizeApiError(res, 200))
          : (res.message || res.messageEn || localizeApiError(res, 200));
        showStatus(msg, true);
        return;
      }
      const okMsg = lang === 'en'
        ? (res?.messageEn || res?.message || tr().aclResetDone)
        : (res?.message || res?.messageEn || tr().aclResetDone);
      showStatus(okMsg, 'ok');
    } catch (err) {
      aclResetBusy = false;
      aclConfirmOpen = false;
      const d = err?.data;
      if (d?.doctor) renderDoctor(d.doctor);
      else if (lastDoctor) renderDoctor(lastDoctor);
      const msg = lang === 'en'
        ? (d?.messageEn || d?.message || err.message)
        : (d?.message || d?.messageEn || err.message);
      showStatus(msg, true);
    }
  }

  function isResettableStorageAclCheck(c) {
    return Boolean(
      c
      && c.id === 'shared_extension_host'
      && c.code === 'STORAGE_ACL_DENIED'
      && c.ruleHint?.kind !== 'owner'
    );
  }

  function renderDoctor(doc) {
    lastDoctor = doc;
    const rawOut = $('doctor-out');
    if (rawOut) rawOut.textContent = JSON.stringify(doc, null, 2);
    const list = $('doctor-list');
    const summaryEl = $('doctor-summary');
    if (!list || !doc || !Array.isArray(doc.checks)) return;

    const hasResettableAcl = doc.checks.some(isResettableStorageAclCheck);
    if (!hasResettableAcl) aclConfirmOpen = false;

    let okCount = 0, warnCount = 0, errCount = 0;
    list.textContent = '';
    for (const c of doc.checks) {
      const isOptionalExt = c.id === 'shared_extension_host';
      const status = (c.ok && !c.error)
        ? 'ok'
        : ((c.code === 'STORAGE_ACL_CHECK_FAILED' || (isOptionalExt && !c.error)) ? 'warn' : 'error');
      if (status === 'ok') okCount += 1;
      else if (status === 'warn') warnCount += 1;
      else errCount += 1;

      const canResetAcl = isResettableStorageAclCheck(c);

      const card = document.createElement('div');
      card.className = 'wcu-doctor-layer';
      const row = document.createElement('div');
      row.className = 'wcu-doctor-layer-row';
      const badge = document.createElement('span');
      badge.className = 'wcu-doctor-badge';
      badge.dataset.status = status;
      badge.textContent = status === 'ok' ? tr().statusOk : (status === 'warn' ? tr().statusWarn : tr().statusErr);
      const name = document.createElement('span');
      name.className = 'wcu-doctor-name';
      name.textContent = tr().doctorNames[c.id] || c.id;
      row.appendChild(badge);
      row.appendChild(name);
      if (canResetAcl) {
        const actions = document.createElement('div');
        actions.className = 'wcu-doctor-layer-actions';
        const resetBtn = document.createElement('button');
        resetBtn.type = 'button';
        resetBtn.className = 'wcu-btn wcu-btn-sm';
        resetBtn.dataset.wcuAclReset = 'true';
        resetBtn.setAttribute?.('data-wcu-acl-reset', 'true');
        resetBtn.setAttribute?.('aria-expanded', aclConfirmOpen ? 'true' : 'false');
        resetBtn.disabled = aclResetBusy;
        resetBtn.textContent = aclResetBusy ? tr().aclResetRunning : tr().aclResetBtn;
        resetBtn.addEventListener('click', () => {
          if (aclResetBusy) return;
          aclConfirmOpen = true;
          renderDoctor(lastDoctor);
        });
        actions.appendChild(resetBtn);
        row.appendChild(actions);
      }
      card.appendChild(row);

      const detail = document.createElement('p');
      detail.className = 'wcu-doctor-detail';
      detail.textContent = describeDoctorCheck(c);
      card.appendChild(detail);

      if (canResetAcl && aclConfirmOpen) {
        const isUnresolved = Boolean(c.ruleHint?.unresolvedSid || c.ruleHint?.principal === 'unresolved SID');
        const box = document.createElement('div');
        box.className = 'wcu-doctor-confirm-box';
        box.dataset.wcuAclConfirmBox = 'true';
        box.setAttribute?.('data-wcu-acl-confirm-box', 'true');
        box.setAttribute?.('role', 'group');

        const prompt = document.createElement('p');
        prompt.className = 'wcu-doctor-confirm-text';
        prompt.textContent = isUnresolved ? tr().aclResetConfirmUnresolved : tr().aclResetConfirm;
        box.appendChild(prompt);

        const btnRow = document.createElement('div');
        btnRow.className = 'wcu-doctor-confirm-actions';

        const confirmBtn = document.createElement('button');
        confirmBtn.type = 'button';
        confirmBtn.className = 'wcu-btn wcu-btn-sm wcu-btn-primary';
        confirmBtn.dataset.wcuAclConfirmBtn = 'true';
        confirmBtn.setAttribute?.('data-wcu-acl-confirm-btn', 'true');
        confirmBtn.disabled = aclResetBusy;
        confirmBtn.textContent = aclResetBusy ? tr().aclResetRunning : tr().aclResetConfirmBtn;
        confirmBtn.addEventListener('click', () => {
          void resetStorageAcl();
        });

        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'wcu-btn wcu-btn-sm';
        cancelBtn.dataset.wcuAclCancelBtn = 'true';
        cancelBtn.setAttribute?.('data-wcu-acl-cancel-btn', 'true');
        cancelBtn.disabled = aclResetBusy;
        cancelBtn.textContent = tr().aclResetCancelBtn;
        cancelBtn.addEventListener('click', () => {
          if (aclResetBusy) return;
          aclConfirmOpen = false;
          renderDoctor(lastDoctor);
        });

        btnRow.appendChild(confirmBtn);
        btnRow.appendChild(cancelBtn);
        box.appendChild(btnRow);
        card.appendChild(box);
      }
      list.appendChild(card);
    }

    if (summaryEl) {
      const total = doc.checks.length;
      const summaryStatus = errCount > 0 ? 'error' : (warnCount > 0 ? 'warn' : (total > 0 ? 'ok' : ''));
      if (summaryEl.dataset) {
        if (summaryStatus) summaryEl.dataset.status = summaryStatus;
        else delete summaryEl.dataset.status;
      }
      if (typeof summaryEl.setAttribute === 'function') {
        if (summaryStatus) summaryEl.setAttribute('data-status', summaryStatus);
        else summaryEl.removeAttribute?.('data-status');
      }
      if (total === 0) {
        summaryEl.textContent = tr().doctorEmpty;
      } else if (warnCount === 0 && errCount === 0) {
        summaryEl.textContent = fmt(tr().doctorOkAll, { total });
      } else {
        summaryEl.textContent = fmt(tr().doctorSummary, { ok: okCount, warn: warnCount, err: errCount, total });
      }
    }
    syncDoctorToggleUi();
  }

  function applyStaticCopy() {
    const c = tr();
    const setText = (id, txt) => { const el = $(id); if (el) el.textContent = txt; };
    if (typeof document !== 'undefined') {
      if (document.documentElement) document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN';
      document.title = c.docTitle;
    }
    setText('page-title', c.pageTitle);
    setText('page-subtitle', c.subtitle);
    setText('btn-check-update', c.checkUpdate);
    setText('btn-shutdown', c.shutdown);
    setText('btn-lang', c.langToggle);
    $('btn-lang')?.setAttribute?.('aria-label', c.langAria);
    setText('pair-heading', c.pairTitle);
    setText('pair-hint', c.pairHint);
    const pairInput = $('pair-input');
    if (pairInput) pairInput.placeholder = c.pairPlaceholder;
    setText('btn-pair', c.pairBtn);
    setText('doctor-title', c.doctorTitle);
    if (!lastDoctor) {
      setText('doctor-summary', c.doctorChecking);
    }
    syncDoctorToggleUi();
    setText('btn-copy-doctor', c.doctorCopy);
    setText('btn-doctor', c.doctorRefresh);
    setText('doctor-raw-summary', c.doctorRawSummary);
    setText('sec-caps-title', c.secCaps);
    setText('sec-caps-tag', c.secCapsTag);
    setText('browser-lane-title', c.browserLaneTitle);
    setText('browser-lane-rec', c.browserLaneRec);
    setText('browser-lane-note', c.browserLaneNote);
    setText('browser-fallback-summary', c.browserFallbackSummary);
    setText('sec-work-title', c.secWork);
    setText('sec-takeover-title', c.secTakeover);
    setText('sec-takeover-tag', c.secTakeoverTag);
    setText('takeover-more-summary', c.takeoverMoreSummary);
    setText('sec-host-extra-title', c.secHostExtra);
    setText('sec-recovery-title', c.recoveryTitle);
    setText('recovery-hint', c.recoveryHint);
    const resumePidInput = $('resume-pid');
    if (resumePidInput) resumePidInput.placeholder = c.resumePidPlaceholder;
    setText('btn-resume-pid', c.resumePidBtn);
    setText('btn-resume-all', c.resumeAllBtn);
    $('save-bar')?.setAttribute?.('aria-label', c.saveBarAria);
    setText('btn-save', c.saveBtn);
    setText('btn-reset', c.resetBtn);
    syncCorruptRecoveryUi();
    const themeBtn = $('btn-theme');
    if (themeBtn) {
      const prefersDark = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        && window.matchMedia('(prefers-color-scheme: dark)').matches;
      const effectiveDark = theme === 'dark' || (theme === 'auto' && prefersDark);
      themeBtn.textContent = effectiveDark ? c.themeLight : c.themeDark;
      themeBtn.setAttribute?.('aria-label', c.themeAria);
    }
  }

  function syncHeaderMeta() {
    const badge = $('harness-badge');
    if (badge) {
      badge.textContent = displayHarnessLabel();
      badge.classList.remove('hidden');
    }
    const ver = $('version-badge');
    if (ver && packageVersion) ver.textContent = 'v' + packageVersion;
  }

  function applyStatePayload(state) {
    currentVersion = state.version;
    fieldMeta = state.meta;
    hotKeys = state.hotFields;
    restartKeys = state.restartFields;
    loadedValues = { ...state.effective };
    savedSettings = state.settings ? { ...state.settings } : {};
    if (state.defaultIndicatorTexts) defaultIndicatorTexts = state.defaultIndicatorTexts;
    if (state.harnessNamespace) harnessNamespace = state.harnessNamespace;
    if (state.harnessDisplayName) harnessDisplayName = state.harnessDisplayName;
    if (state.packageVersion) packageVersion = state.packageVersion;
    hostPrefs = state.hostPreferences || null;
    currentHostVersion = Number.isSafeInteger(hostPrefs?.version) ? hostPrefs.version : 0;
    hostLoadedValues = {};
    if (hostPrefs && Array.isArray(hostPrefs.items)) {
      for (const item of hostPrefs.items) hostLoadedValues[item.id] = Boolean(item.value);
    }
    syncHeaderMeta();
    renderAllFields(loadedValues);
    updateDirtyBar();
  }

  function syncCorruptRecoveryUi() {
    const box = $('corrupt-recovery-box');
    const titleEl = $('corrupt-recovery-title');
    const descEl = $('corrupt-recovery-desc');
    const recoverBtn = $('btn-corrupt-recover');
    const reloadBtn = $('btn-corrupt-reload');
    const confirmBox = $('corrupt-confirm-box');
    const confirmText = $('corrupt-confirm-text');
    const confirmBtn = $('btn-corrupt-confirm');
    const cancelBtn = $('btn-corrupt-cancel');
    const c = tr();
    if (titleEl) titleEl.textContent = c.corruptRecoveryTitle;
    if (descEl) descEl.textContent = c.corruptRecoveryDesc;
    if (recoverBtn) {
      recoverBtn.textContent = corruptRecoverBusy ? c.corruptRecovering : c.corruptRecoverBtn;
      recoverBtn.disabled = corruptRecoverBusy;
      recoverBtn.setAttribute?.('aria-expanded', corruptConfirmOpen ? 'true' : 'false');
    }
    if (reloadBtn) {
      reloadBtn.textContent = c.corruptReloadBtn;
      reloadBtn.disabled = corruptRecoverBusy;
    }
    if (confirmText) confirmText.textContent = c.corruptConfirmText;
    if (confirmBtn) {
      confirmBtn.textContent = corruptRecoverBusy ? c.corruptRecovering : c.corruptConfirmBtn;
      confirmBtn.disabled = corruptRecoverBusy;
    }
    if (cancelBtn) {
      cancelBtn.textContent = c.corruptCancelBtn;
      cancelBtn.disabled = corruptRecoverBusy;
    }
    if (!corruptRecoveryState) {
      box?.classList?.add('hidden');
      confirmBox?.classList?.add('hidden');
      return;
    }
    box?.classList?.remove('hidden');
    if (corruptConfirmOpen) confirmBox?.classList?.remove('hidden');
    else confirmBox?.classList?.add('hidden');
  }

  async function loadAll() {
    let state;
    try {
      state = await api('GET', '/api/state');
    } catch (err) {
      const d = err?.data || {};
      if (d.harnessNamespace) harnessNamespace = d.harnessNamespace;
      if (d.harnessDisplayName) harnessDisplayName = d.harnessDisplayName;
      if (d.packageVersion) packageVersion = d.packageVersion;
      if (d.harnessNamespace || d.harnessDisplayName || d.packageVersion) syncHeaderMeta();
      $('settings-root')?.classList.add('hidden');
      $('pair-box')?.classList.add('hidden');
      const isConfirmedCorrupt = err?.code === 'STANDALONE_SETTINGS_CORRUPT'
        && d.corrupt === true
        && d.recoverable !== false
        && typeof d.corruptHash === 'string'
        && /^[a-f0-9]{64}$/i.test(d.corruptHash);
      corruptRecoveryState = isConfirmedCorrupt
        ? { hash: d.corruptHash.toLowerCase() }
        : null;
      corruptConfirmOpen = false;
      syncCorruptRecoveryUi();
      showStatus(err.message, true);
      return false;
    }
    corruptRecoveryState = null;
    corruptConfirmOpen = false;
    syncCorruptRecoveryUi();
    applyStatePayload(state);
    $('settings-root')?.classList.remove('hidden');
    $('pair-box')?.classList.add('hidden');
    const doc = await api('GET', '/api/doctor');
    renderDoctor(doc);
    return true;
  }

  async function recoverCorruptSettings() {
    if (corruptRecoverBusy || !corruptRecoveryState?.hash) return;
    corruptRecoverBusy = true;
    syncCorruptRecoveryUi();
    try {
      const payload = { confirmed: true, expectedCorruptHash: corruptRecoveryState.hash };
      const res = await api('POST', '/api/settings/recover', payload);
      corruptRecoverBusy = false;
      corruptRecoveryState = null;
      corruptConfirmOpen = false;
      syncCorruptRecoveryUi();
      applyStatePayload(res);
      $('settings-root')?.classList.remove('hidden');
      $('pair-box')?.classList.add('hidden');
      try {
        const doc = await api('GET', '/api/doctor');
        renderDoctor(doc);
      } catch {}
      showStatus(fmt(tr().corruptRecoverDone, { backup: res.backupFile || 'settings.corrupt.json' }), 'ok');
    } catch (err) {
      corruptRecoverBusy = false;
      corruptConfirmOpen = false;
      if (err?.code === 'STANDALONE_SETTINGS_ALREADY_VALID') {
        const loaded = await loadAll();
        if (loaded) showStatus(tr().errors.STANDALONE_SETTINGS_ALREADY_VALID, false);
        return;
      }
      if (err?.code === 'STANDALONE_SETTINGS_CONCURRENT_MODIFICATION') {
        await loadAll();
        showStatus(tr().errors.STANDALONE_SETTINGS_CONCURRENT_MODIFICATION, true);
        return;
      }
      if (err?.code !== 'STANDALONE_SETTINGS_CORRUPT' && err?.code !== 'STANDALONE_SETTINGS_LOCK_TIMEOUT' && err?.code !== 'STANDALONE_SETTINGS_BACKUP_FAILED') {
        corruptRecoveryState = null;
      }
      syncCorruptRecoveryUi();
      showStatus(err.message, true);
    }
  }

  async function saveChanges() {
    let submitSnapshot = null;
    try {
      const validationErrors = validateFormInputs();
      syncFieldValidationUi(validationErrors);
      if (validationErrors.length > 0) {
        updateDirtyBar();
        showStatus(validationErrors[0].message, true);
        validationErrors[0].el?.focus?.();
        return;
      }
      const patch = collectPatch();
      const hostPatch = collectHostPatch();
      const hasMain = Object.keys(patch).length > 0;
      const hasHost = Object.keys(hostPatch).length > 0;
      if (!hasMain && !hasHost) {
        showStatus(tr().noChanges, false);
        return;
      }
      const payload = { expectedVersion: currentVersion, patch };
      if (hasHost) {
        payload.hostPatch = hostPatch;
        payload.expectedHostVersion = currentHostVersion;
      }
      submitSnapshot = captureFormDomSnapshot();
      const res = await api('POST', '/api/settings', payload);
      currentVersion = res.version;
      loadedValues = { ...res.effective };
      if (res.settings) savedSettings = { ...res.settings };
      syncFormFromEffective(loadedValues, submitSnapshot);
      if (res.hostPreferences) {
        const preservedHostValues = {};
        for (const item of res.hostPreferences.items || []) {
          const el = $('hp-' + item.id);
          if (el && Object.hasOwn(submitSnapshot.host, item.id)) {
            const curChecked = Boolean(el.checked);
            if (curChecked !== submitSnapshot.host[item.id]) {
              preservedHostValues[item.id] = curChecked;
            }
          }
        }
        hostPrefs = res.hostPreferences;
        currentHostVersion = Number.isSafeInteger(hostPrefs.version) ? hostPrefs.version : currentHostVersion;
        hostLoadedValues = {};
        for (const item of hostPrefs.items || []) hostLoadedValues[item.id] = Boolean(item.value);
        renderHostPreferences(preservedHostValues);
      }
      updateDirtyBar();
      const parts = [];
      if (hasMain) {
        parts.push(res.restartRequired
          ? fmt(tr().savedRestart, { v: res.version, keys: (res.restartChanged || []).map(fieldLabel).join(', ') })
          : fmt(tr().savedHot, { v: res.version }));
      }
      if (hasHost) {
        parts.push(res.hostMessage || tr().savedHostOnly);
      }
      showStatus(parts.join(' '), 'ok');
    } catch (err) {
      const d = err?.data;
      if (d?.partialSuccess && d.mainSaved) {
        currentVersion = d.version;
        loadedValues = { ...d.effective };
        if (d.settings) savedSettings = { ...d.settings };
        syncFormFromEffective(loadedValues, submitSnapshot);
        if (d.hostPreferences) {
          hostPrefs = d.hostPreferences;
          currentHostVersion = Number.isSafeInteger(hostPrefs.version) ? hostPrefs.version : currentHostVersion;
          hostLoadedValues = {};
          for (const item of hostPrefs.items || []) hostLoadedValues[item.id] = Boolean(item.value);
        }
        updateDirtyBar();
        const prefix = tr().partialMainSavedPrefix;
        showStatus(prefix + err.message, true);
        return;
      }
      showStatus(err.message, true);
    }
  }

  async function pairWith(code) {
    const res = await api('POST', '/api/pair', { pairCode: code });
    sessionToken = res.token;
    $('pair-box')?.classList.add('hidden');
    const loaded = await loadAll();
    if (loaded) showStatus(tr().connected, 'ok');
  }

  $('btn-pair')?.addEventListener('click', () => {
    const code = $('pair-input').value.trim();
    $('pair-input').value = '';
    if (!code) return;
    pairWith(code).catch(err => showStatus(err.message, true));
  });
  $('pair-input')?.addEventListener('keydown', ev => {
    if (ev.key === 'Enter') $('btn-pair')?.click?.();
  });
  $('btn-corrupt-recover')?.addEventListener('click', () => {
    if (corruptRecoverBusy || !corruptRecoveryState) return;
    corruptConfirmOpen = true;
    syncCorruptRecoveryUi();
  });
  $('btn-corrupt-cancel')?.addEventListener('click', () => {
    if (corruptRecoverBusy) return;
    corruptConfirmOpen = false;
    syncCorruptRecoveryUi();
  });
  $('btn-corrupt-confirm')?.addEventListener('click', () => {
    void recoverCorruptSettings();
  });
  $('btn-corrupt-reload')?.addEventListener('click', async () => {
    if (corruptRecoverBusy) return;
    const loaded = await loadAll();
    if (loaded) showStatus(tr().corruptReloaded, 'ok');
  });
  $('btn-save')?.addEventListener('click', () => saveChanges());
  $('btn-reset')?.addEventListener('click', async () => {
    try {
      const res = await api('POST', '/api/reset', { expectedVersion: currentVersion });
      currentVersion = res.version;
      await loadAll();
      const needsRestart = Boolean(
        res.restartRequired
        || (Array.isArray(res.restartChanged) && res.restartChanged.length > 0)
        || (Array.isArray(res.restartKeys) && res.restartKeys.length > 0)
      );
      showStatus(fmt(needsRestart ? tr().resetDoneRestart : tr().resetDone, { v: res.version }), 'ok');
    } catch (err) { showStatus(err.message, true); }
  });
  $('btn-resume-pid')?.addEventListener('click', async () => {
    try {
      const rawPid = $('resume-pid').value.trim();
      if (!/^[1-9]\\d{0,9}$/.test(rawPid)) {
        showStatus(tr().invalidPid, true);
        return;
      }
      await api('POST', '/api/resume', { pid: Number(rawPid) });
      showStatus(fmt(tr().resumedPid, { pid: rawPid }), 'ok');
    } catch (err) { showStatus(err.message, true); }
  });
  $('btn-resume-all')?.addEventListener('click', async () => {
    try {
      await api('POST', '/api/resume', { all: true });
      showStatus(tr().resumedAll, 'ok');
    } catch (err) { showStatus(err.message, true); }
  });
  $('btn-doctor')?.addEventListener('click', async () => {
    try {
      aclConfirmOpen = false;
      const doc = await api('GET', '/api/doctor');
      renderDoctor(doc);
      showStatus(tr().doctorRefreshed, 'ok');
    } catch (err) { showStatus(err.message, true); }
  });
  $('btn-toggle-doctor')?.addEventListener('click', () => {
    doctorExpanded = !doctorExpanded;
    if (!doctorExpanded) aclConfirmOpen = false;
    syncDoctorToggleUi();
    if (lastDoctor) renderDoctor(lastDoctor);
  });
  $('btn-copy-doctor')?.addEventListener('click', async () => {
    try {
      if (!lastDoctor) return;
      const text = JSON.stringify(lastDoctor, null, 2);
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        showStatus(tr().doctorCopied, 'ok');
      } else {
        showStatus(tr().doctorCopyFail, false);
      }
    } catch {
      showStatus(tr().doctorCopyFail, false);
    }
  });
  $('btn-check-update')?.addEventListener('click', async () => {
    try {
      showStatus(tr().checkingUpdate, false);
      const info = await api('GET', '/api/update-check');
      const msg = info.updateAvailable
        ? fmt(tr().updateAvail, { latest: info.latestVersion, cur: info.currentVersion, cmd: info.upgradeCommand })
        : fmt(tr().updateLatest, { cur: info.currentVersion, latest: info.latestVersion });
      showStatus(msg, 'ok');
    } catch (err) { showStatus(err.message, true); }
  });
  $('btn-shutdown')?.addEventListener('click', async () => {
    try {
      await api('POST', '/api/shutdown', {});
      showStatus(tr().shuttingDown, false);
    } catch (err) { showStatus(err.message, true); }
  });
  $('btn-theme')?.addEventListener('click', () => {
    const prefersDark = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-color-scheme: dark)').matches;
    const effectiveDark = theme === 'dark' || (theme === 'auto' && prefersDark);
    theme = effectiveDark ? 'light' : 'dark';
    document.documentElement?.setAttribute?.('data-theme', theme);
    applyStaticCopy();
  });
  $('btn-lang')?.addEventListener('click', () => {
    const curVals = readCurrentValues();
    const curHost = {};
    if (hostPrefs && Array.isArray(hostPrefs.items)) {
      for (const it of hostPrefs.items) {
        const el = $('hp-' + it.id);
        curHost[it.id] = el ? Boolean(el.checked) : Boolean(hostLoadedValues[it.id]);
      }
    }
    lang = lang === 'zh' ? 'en' : 'zh';
    applyStaticCopy();
    if (sessionToken) syncHeaderMeta();
    if (hotKeys.length > 0 || restartKeys.length > 0) {
      renderAllFields(curVals);
      for (const [id, v] of Object.entries(curHost)) {
        const el = $('hp-' + id);
        if (el) {
          el.checked = v;
          const card = el.closest?.('.wcu-host-card');
          if (card) card.dataset.checked = v ? 'true' : 'false';
        }
      }
      updateDirtyBar();
    }
    if (lastDoctor) renderDoctor(lastDoctor);
  });

  applyStaticCopy();

  // Extract one-time pairing secret from fragment and wipe URL immediately.
  const hash = location.hash || '';
  const m = /(?:^#|&)pair=([a-f0-9]{32,128})(?:&|$)/i.exec(hash);
  if (hash) history.replaceState(null, '', '/');
  if (m && m[1]) {
    pairWith(m[1]).catch(err => {
      if (!sessionToken) $('pair-box')?.classList.remove('hidden');
      showStatus(err.message, true);
    });
  } else {
    $('pair-box')?.classList.remove('hidden');
  }
})();
`;
