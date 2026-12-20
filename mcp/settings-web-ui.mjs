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

    <div id="settings-root" class="hidden">
      <!-- 1. Scene Presets -->
      <div id="presets-region" class="wcu-region" role="region" aria-labelledby="presets-title">
        <div class="wcu-region-head">
          <span id="presets-title" class="wcu-region-title">场景预设</span>
          <span id="preset-active-tag" class="wcu-tag">自定义</span>
        </div>
        <div id="preset-grid" class="wcu-preset-grid"></div>
        <div id="preset-preview" class="wcu-preset-preview hidden"></div>
      </div>

      <!-- 2. Visual Environment Check -->
      <div id="doctor-region" class="wcu-region" role="region" aria-labelledby="doctor-title">
        <div class="wcu-doctor-head">
          <span id="doctor-title" class="wcu-region-title">环境检查</span>
          <span id="doctor-summary" class="wcu-doctor-summary">正在检查…</span>
          <div class="wcu-doctor-tools">
            <button id="btn-copy-doctor" type="button" class="wcu-btn wcu-btn-sm">复制诊断信息</button>
            <button id="btn-doctor" type="button" class="wcu-btn wcu-btn-sm">重新检查</button>
            <button id="btn-toggle-doctor" type="button" class="wcu-btn wcu-btn-sm">收起</button>
          </div>
        </div>
        <div id="doctor-list" class="wcu-doctor-list"></div>
        <details id="doctor-raw-wrap" class="wcu-detail wcu-doctor-raw">
          <summary id="doctor-raw-summary">查看脱敏 JSON 原文</summary>
          <pre id="doctor-out" class="wcu-pre"></pre>
        </details>
      </div>

      <!-- 3. Core Capabilities & Browser -->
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

      <!-- 4. Work Mode, Tools & Task Notes -->
      <section class="wcu-section" aria-labelledby="sec-work-title">
        <div class="wcu-section-head">
          <h2 id="sec-work-title">工作方式与工具</h2>
        </div>
        <div id="sec-work-grid" class="wcu-grid"></div>
        <div id="host-pref-work" class="wcu-host-list hidden"></div>
      </section>

      <!-- 5. Takeover Indicator & Progress Overlay -->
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

      <!-- 6. Manual Resume & Recovery -->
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
    --wcu-muted:#a3aab8;
    --wcu-subtle:#7d8594;
    --wcu-line:rgba(255,255,255,.08);
    --wcu-line-strong:rgba(255,255,255,.18);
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
  --wcu-muted:#a3aab8;
  --wcu-subtle:#7d8594;
  --wcu-line:rgba(255,255,255,.08);
  --wcu-line-strong:rgba(255,255,255,.18);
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
.wcu-title-left{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.wcu-title-left h1{margin:0;font-size:20px;line-height:1.3;font-weight:700;letter-spacing:-.01em}
.wcu-version{font-size:12.5px;color:var(--wcu-subtle);font-weight:500}
.wcu-title-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.wcu-subtitle{margin:5px 0 0;font-size:12.5px;color:var(--wcu-muted)}
.wcu-badge{display:inline-flex;align-items:center;height:22px;padding:0 9px;border-radius:999px;font-size:11.5px;font-weight:600}
.wcu-badge-accent{background:var(--wcu-accent-soft);color:var(--wcu-accent);border:1px solid var(--wcu-accent-stroke)}

.wcu-region,.wcu-section{
  background:var(--wcu-card);
  border:1px solid var(--wcu-card-stroke);
  border-radius:16px;
  padding:14px 16px;
  margin-bottom:12px;
}
.wcu-section-subtle{padding:10px 16px}
.wcu-section-head,.wcu-region-head{
  display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:10px;min-height:24px;
}
.wcu-section-head h2,.wcu-region-title{margin:0;font-size:15px;font-weight:600;line-height:1.4;color:var(--wcu-fg)}
.wcu-tag{
  display:inline-flex;align-items:center;height:20px;padding:0 7px;border-radius:999px;
  border:1px solid var(--wcu-line-strong);font-size:11px;line-height:1;color:var(--wcu-muted);white-space:nowrap;
}
.wcu-tag-accent{color:var(--wcu-accent);border-color:var(--wcu-accent-stroke);background:var(--wcu-accent-soft);font-weight:600}
.wcu-tag-ok{color:var(--wcu-ok);border-color:color-mix(in srgb,var(--wcu-ok) 45%,transparent);background:var(--wcu-ok-soft)}
.wcu-tag-warn{color:var(--wcu-warn);border-color:color-mix(in srgb,var(--wcu-warn) 45%,transparent);background:var(--wcu-warn-soft)}
.wcu-hint{margin:4px 0 0;font-size:12px;line-height:1.55;color:var(--wcu-subtle)}

/* Status banner */
.wcu-status{
  margin-bottom:12px;padding:10px 14px;border-radius:12px;font-size:13px;line-height:1.5;
  background:var(--wcu-accent-soft);border:1px solid var(--wcu-accent-stroke);color:var(--wcu-fg);
}
.wcu-status.err{background:var(--wcu-err-soft);border-color:color-mix(in srgb,var(--wcu-err) 50%,transparent);color:var(--wcu-err)}
.wcu-status.ok{background:var(--wcu-ok-soft);border-color:color-mix(in srgb,var(--wcu-ok) 45%,transparent);color:var(--wcu-ok)}

/* Buttons */
.wcu-btn{
  display:inline-flex;align-items:center;justify-content:center;gap:6px;
  height:34px;padding:0 14px;border-radius:10px;border:1px solid var(--wcu-line-strong);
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

/* Scene Presets */
.wcu-preset-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}
@media (max-width:580px){.wcu-preset-grid{grid-template-columns:1fr}}
.wcu-preset-btn{
  display:flex;flex-direction:column;align-items:flex-start;gap:3px;
  padding:10px 12px;border-radius:12px;border:1px solid var(--wcu-line-strong);
  background:var(--wcu-control);color:var(--wcu-fg);text-align:left;cursor:pointer;
  transition:border-color .14s,background .14s,box-shadow .14s;
}
.wcu-preset-btn:hover{background:var(--wcu-hover)}
.wcu-preset-btn[data-active="true"]{border-color:var(--wcu-accent);background:var(--wcu-accent-soft)}
.wcu-preset-btn[data-previewing="true"]{border-color:var(--wcu-accent);box-shadow:0 0 0 1px var(--wcu-accent)}
.wcu-preset-name{font-size:13px;font-weight:600;line-height:1.35;color:var(--wcu-fg)}
.wcu-preset-desc{font-size:11.5px;line-height:1.4;color:var(--wcu-subtle)}
.wcu-preset-preview{
  margin-top:10px;padding:10px 12px;border-radius:12px;
  background:var(--wcu-sunken);border:1px solid var(--wcu-line-strong);font-size:12.5px;color:var(--wcu-muted);
}
.wcu-preset-preview strong{color:var(--wcu-fg);font-size:12.5px}
.wcu-preset-diff-list{margin:6px 0;padding:0;list-style:none;display:flex;flex-direction:column;gap:4px}
.wcu-preset-diff-item{display:flex;align-items:baseline;justify-content:space-between;gap:8px;flex-wrap:wrap;font-size:12px;color:var(--wcu-fg)}
.wcu-preset-diff-vals{color:var(--wcu-muted)}
.wcu-preset-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:8px}

/* Doctor Panel */
.wcu-doctor-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.wcu-doctor-summary{font-size:12.5px;color:var(--wcu-muted)}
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
input[type="checkbox"][role="switch"]:disabled{opacity:.45;cursor:not-allowed}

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
  let previewPresetId = null;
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
      presetsTitle: '场景预设',
      presetCustom: '自定义',
      presetActive: '当前：',
      presetPreviewTitle: '预览将变更 {n} 项设置',
      presetNoChanges: '当前配置已与该预设一致。',
      presetRestartNote: '包含需重启项，保存后请重启对应 MCP 客户端使其生效。',
      presetCancel: '取消',
      presetApply: '应用并保存',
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
        STANDALONE_SETTINGS_CORRUPT: '本机配置文件损坏或格式无效，可点击“恢复操控默认设置”重新生成。',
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
        learningMode: { explicit: '按需记录（推荐）', auto: '自动记录', off: '关闭' },
        indicatorPosition: { top: '顶部', bottom: '底部' },
        progressOverlayPosition: {
          'top-right': '右上角',
          'top-left': '左上角',
          'bottom-right': '右下角',
          'bottom-left': '左下角',
          custom: '自定义（拖动设定）',
        },
      },
      presets: {
        daily_office: { name: '日常协作（推荐）', desc: '少打扰 · 浏览器操控 · 进度浮窗' },
        privacy_isolated: { name: '隐私隔离', desc: '少打扰 · 关闭远程调试 · 关闭操作经验' },
        fast_foreground: { name: '极速前台', desc: '前台操作 · 常用工具' },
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
      presetsTitle: 'Scene presets',
      presetCustom: 'Custom',
      presetActive: 'Active: ',
      presetPreviewTitle: 'Preview {n} change(s)',
      presetNoChanges: 'Current settings already match this preset.',
      presetRestartNote: 'Includes settings that require restarting your MCP client after saving.',
      presetCancel: 'Cancel',
      presetApply: 'Apply & save',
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
        STANDALONE_SETTINGS_CORRUPT: 'Local settings file is corrupt or invalid. Click "Reset control settings" to recreate it.',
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
      presets: {
        daily_office: { name: 'Daily collaboration (recommended)', desc: 'Low disruption · Browser control · Progress overlay' },
        privacy_isolated: { name: 'Privacy isolated', desc: 'Low disruption · Remote debugging off · Task notes off' },
        fast_foreground: { name: 'Fast foreground', desc: 'Foreground · Essentials tools' },
      },
      doctorNames: {
        node_runtime: '1. Node.js runtime',
        native_helpers: '2. Desktop helper files',
        standalone_settings: '3. Standalone settings file',
        shared_extension_host: '4. Extension connection files (optional)',
      },
    },
  };

  const SCENE_PRESETS = {
    daily_office: {
      desktopTarget: 'quiet',
      computerUseEnabled: true,
      browserEnabled: true,
      browserVisible: true,
      browserAttachUser: false,
      progressOverlayEnabled: true,
      learningMode: 'explicit',
      toolPreset: 'full',
    },
    privacy_isolated: {
      desktopTarget: 'quiet',
      computerUseEnabled: true,
      browserEnabled: true,
      browserAttachUser: false,
      progressOverlayEnabled: true,
      learningMode: 'off',
      toolPreset: 'full',
    },
    fast_foreground: {
      desktopTarget: 'fast',
      computerUseEnabled: true,
      browserEnabled: true,
      browserVisible: true,
      progressOverlayEnabled: true,
      toolPreset: 'lite',
    },
  };
  const PRESET_ORDER = ['daily_office', 'fast_foreground', 'privacy_isolated'];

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
  function formatDisplayValue(key, val) {
    const meta = fieldMeta[key];
    if (!meta) return String(val ?? '');
    if (meta.type === 'boolean') return val ? (lang === 'en' ? 'On' : '开') : (lang === 'en' ? 'Off' : '关');
    if (meta.type === 'enum') return enumLabel(key, val);
    return String(val ?? '');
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

  function buildControl(key, meta, val) {
    let ctrl;
    if (meta.type === 'boolean') {
      ctrl = document.createElement('input');
      ctrl.type = 'checkbox';
      ctrl.setAttribute('role', 'switch');
      ctrl.checked = Boolean(val);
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
      ctrl.value = String(val ?? meta.default);
    } else {
      ctrl = document.createElement('input');
      ctrl.type = 'text';
      ctrl.className = 'wcu-input';
      if (key === 'indicatorText') {
        const brandedDef = defaultIndicatorTexts?.[lang] || '';
        const hasCustom = Object.hasOwn(savedSettings, 'indicatorText') && String(savedSettings.indicatorText || '').trim().length > 0;
        ctrl.placeholder = brandedDef || String(val ?? '');
        ctrl.value = hasCustom ? String(val ?? '') : (brandedDef || String(val ?? ''));
      } else {
        ctrl.value = String(val ?? '');
      }
      if (meta.maxLength) ctrl.maxLength = meta.maxLength;
    }
    ctrl.id = 'f-' + key;
    ctrl.dataset.key = key;
    ctrl.addEventListener('change', () => {
      updateDirtyBar();
      renderPresets();
    });
    if (meta.type === 'string' || meta.type === 'shortcut' || meta.type === 'integer') {
      ctrl.addEventListener('input', () => {
        updateDirtyBar();
        renderPresets();
      });
    }
    return ctrl;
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
      range.min = String(meta.min);
      range.max = String(meta.max);
      range.value = ctrl.value;
      range.addEventListener('input', () => {
        ctrl.value = range.value;
        updateDirtyBar();
      });
      ctrl.addEventListener('input', () => {
        range.value = ctrl.value;
      });
      row.appendChild(range);
      row.appendChild(ctrl);
      wrap.appendChild(row);
    } else if (meta.type === 'shortcut') {
      wrap.appendChild(buildShortcutRow(key, ctrl));
    } else {
      wrap.appendChild(ctrl);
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

  function renderHostPreferences() {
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
      const checked = Boolean(hostLoadedValues[item.id]);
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
    const takeoverMoreKeys = ['indicatorText', 'physicalEscOnly', 'indicatorStopHint', 'indicatorPosition', 'progressOverlayOpacity', 'progressOverlayPosition', 'progressOverlayLocked', 'progressLockShortcut'];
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

  function readCurrentValues() {
    const out = { ...loadedValues };
    for (const key of [...hotKeys, ...restartKeys]) {
      const el = $('f-' + key);
      const meta = fieldMeta[key];
      if (!el || !meta) continue;
      if (meta.type === 'boolean') out[key] = Boolean(el.checked);
      else if (meta.type === 'integer') out[key] = Number.parseInt(el.value, 10);
      else if (meta.type === 'enum' && meta.nullable && el.value === '') out[key] = null;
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
      else if (meta.type === 'integer') nextVal = Number.parseInt(el.value, 10);
      else if (meta.type === 'enum' && meta.nullable && el.value === '') nextVal = null;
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
    const summary = $('dirty-summary');
    const pill = $('dirty-restart-pill');
    const saveBtn = $('btn-save');
    if (!summary) return;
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

  function detectActivePreset(vals) {
    for (const id of PRESET_ORDER) {
      const spec = SCENE_PRESETS[id];
      const matches = Object.entries(spec).every(([k, v]) => (vals[k] ?? null) === v);
      if (matches) return id;
    }
    return null;
  }

  function computePresetChanges(presetId, vals) {
    const spec = SCENE_PRESETS[presetId];
    if (!spec) return [];
    const changes = [];
    for (const [k, after] of Object.entries(spec)) {
      if (!fieldMeta[k]) continue;
      const before = vals[k] === undefined ? null : vals[k];
      if (before !== after) changes.push({ key: k, before, after, restart: restartKeys.includes(k) });
    }
    return changes;
  }

  function renderPresets() {
    const grid = $('preset-grid');
    const activeTag = $('preset-active-tag');
    const preview = $('preset-preview');
    if (!grid) return;
    const curVals = readCurrentValues();
    const activeId = detectActivePreset(curVals);

    if (activeTag) {
      if (activeId) {
        activeTag.className = 'wcu-tag wcu-tag-accent';
        activeTag.textContent = tr().presetActive + tr().presets[activeId].name;
      } else {
        activeTag.className = 'wcu-tag';
        activeTag.textContent = tr().presetCustom;
      }
    }

    grid.textContent = '';
    for (const id of PRESET_ORDER) {
      const info = tr().presets[id];
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'wcu-preset-btn';
      btn.dataset.active = activeId === id ? 'true' : 'false';
      btn.dataset.previewing = previewPresetId === id ? 'true' : 'false';
      const name = document.createElement('span');
      name.className = 'wcu-preset-name';
      name.textContent = info.name;
      const desc = document.createElement('span');
      desc.className = 'wcu-preset-desc';
      desc.textContent = info.desc;
      btn.appendChild(name);
      btn.appendChild(desc);
      btn.addEventListener('click', () => {
        previewPresetId = previewPresetId === id ? null : id;
        renderPresets();
      });
      grid.appendChild(btn);
    }

    if (!preview) return;
    if (!previewPresetId) {
      preview.classList.add('hidden');
      preview.textContent = '';
      return;
    }
    preview.classList.remove('hidden');
    preview.textContent = '';
    const changes = computePresetChanges(previewPresetId, curVals);
    if (changes.length === 0) {
      const row = document.createElement('div');
      row.className = 'wcu-preset-actions';
      const txt = document.createElement('span');
      txt.textContent = tr().presetNoChanges;
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'wcu-btn wcu-btn-sm';
      cancel.textContent = tr().presetCancel;
      cancel.addEventListener('click', () => { previewPresetId = null; renderPresets(); });
      row.appendChild(txt);
      row.appendChild(cancel);
      preview.appendChild(row);
      return;
    }
    const title = document.createElement('strong');
    title.textContent = fmt(tr().presetPreviewTitle, { n: changes.length });
    preview.appendChild(title);
    const ul = document.createElement('ul');
    ul.className = 'wcu-preset-diff-list';
    for (const ch of changes) {
      const li = document.createElement('li');
      li.className = 'wcu-preset-diff-item';
      const kSpan = document.createElement('span');
      kSpan.textContent = fieldLabel(ch.key);
      const vSpan = document.createElement('span');
      vSpan.className = 'wcu-preset-diff-vals';
      vSpan.textContent = formatDisplayValue(ch.key, ch.before) + ' → ' + formatDisplayValue(ch.key, ch.after);
      li.appendChild(kSpan);
      li.appendChild(vSpan);
      ul.appendChild(li);
    }
    preview.appendChild(ul);
    if (changes.some(c => c.restart)) {
      const note = document.createElement('p');
      note.className = 'wcu-hint';
      note.textContent = tr().presetRestartNote;
      preview.appendChild(note);
    }
    const actions = document.createElement('div');
    actions.className = 'wcu-preset-actions';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'wcu-btn wcu-btn-sm';
    cancelBtn.textContent = tr().presetCancel;
    cancelBtn.addEventListener('click', () => { previewPresetId = null; renderPresets(); });
    const applyBtn = document.createElement('button');
    applyBtn.type = 'button';
    applyBtn.className = 'wcu-btn wcu-btn-sm wcu-btn-primary';
    applyBtn.textContent = tr().presetApply;
    applyBtn.addEventListener('click', async () => {
      const spec = SCENE_PRESETS[previewPresetId];
      for (const [k, v] of Object.entries(spec)) {
        const el = $('f-' + k);
        const meta = fieldMeta[k];
        if (!el || !meta) continue;
        if (meta.type === 'boolean') el.checked = Boolean(v);
        else el.value = v === null ? '' : String(v);
      }
      previewPresetId = null;
      renderPresets();
      updateDirtyBar();
      await saveChanges();
    });
    actions.appendChild(cancelBtn);
    actions.appendChild(applyBtn);
    preview.appendChild(actions);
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

  function renderDoctor(doc) {
    lastDoctor = doc;
    const rawOut = $('doctor-out');
    if (rawOut) rawOut.textContent = JSON.stringify(doc, null, 2);
    const list = $('doctor-list');
    const summaryEl = $('doctor-summary');
    const toggleBtn = $('btn-toggle-doctor');
    if (!list || !doc || !Array.isArray(doc.checks)) return;

    let okCount = 0, warnCount = 0, errCount = 0;
    list.textContent = '';
    for (const c of doc.checks) {
      const isOptionalExt = c.id === 'shared_extension_host';
      const status = (c.ok && !c.error) ? 'ok' : ((isOptionalExt && !c.error) ? 'warn' : 'error');
      if (status === 'ok') okCount += 1;
      else if (status === 'warn') warnCount += 1;
      else errCount += 1;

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
      card.appendChild(row);

      const detail = document.createElement('p');
      detail.className = 'wcu-doctor-detail';
      detail.textContent = describeDoctorCheck(c);
      card.appendChild(detail);
      list.appendChild(card);
    }

    if (summaryEl) {
      const total = doc.checks.length;
      if (total === 0) {
        summaryEl.textContent = tr().doctorEmpty;
      } else if (warnCount === 0 && errCount === 0) {
        summaryEl.textContent = fmt(tr().doctorOkAll, { total });
      } else {
        summaryEl.textContent = fmt(tr().doctorSummary, { ok: okCount, warn: warnCount, err: errCount, total });
      }
    }
    if (doctorExpanded) list.classList.remove('hidden');
    else list.classList.add('hidden');
    if (toggleBtn) toggleBtn.textContent = doctorExpanded ? tr().doctorCollapse : tr().doctorExpand;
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
    setText('presets-title', c.presetsTitle);
    setText('doctor-title', c.doctorTitle);
    if (!lastDoctor) {
      setText('doctor-summary', c.doctorChecking);
      setText('btn-toggle-doctor', doctorExpanded ? c.doctorCollapse : c.doctorExpand);
    }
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
    renderPresets();
    updateDirtyBar();
  }

  async function loadAll() {
    const state = await api('GET', '/api/state');
    applyStatePayload(state);
    $('settings-root')?.classList.remove('hidden');
    $('pair-box')?.classList.add('hidden');
    const doc = await api('GET', '/api/doctor');
    renderDoctor(doc);
  }

  async function saveChanges() {
    try {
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
      const res = await api('POST', '/api/settings', payload);
      currentVersion = res.version;
      loadedValues = { ...res.effective };
      if (res.settings) savedSettings = { ...res.settings };
      if (res.hostPreferences) {
        hostPrefs = res.hostPreferences;
        currentHostVersion = Number.isSafeInteger(hostPrefs.version) ? hostPrefs.version : currentHostVersion;
        hostLoadedValues = {};
        for (const item of hostPrefs.items || []) hostLoadedValues[item.id] = Boolean(item.value);
        renderHostPreferences();
      }
      renderPresets();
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
        if (d.hostPreferences) {
          hostPrefs = d.hostPreferences;
          currentHostVersion = Number.isSafeInteger(hostPrefs.version) ? hostPrefs.version : currentHostVersion;
          hostLoadedValues = {};
          for (const item of hostPrefs.items || []) hostLoadedValues[item.id] = Boolean(item.value);
        }
        renderPresets();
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
    await loadAll();
    showStatus(tr().connected, 'ok');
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
  $('btn-save')?.addEventListener('click', () => saveChanges());
  $('btn-reset')?.addEventListener('click', async () => {
    try {
      const res = await api('POST', '/api/reset', { expectedVersion: currentVersion });
      currentVersion = res.version;
      previewPresetId = null;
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
      const doc = await api('GET', '/api/doctor');
      renderDoctor(doc);
      showStatus(tr().doctorRefreshed, 'ok');
    } catch (err) { showStatus(err.message, true); }
  });
  $('btn-toggle-doctor')?.addEventListener('click', () => {
    doctorExpanded = !doctorExpanded;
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
    renderAllFields(curVals);
    for (const [id, v] of Object.entries(curHost)) {
      const el = $('hp-' + id);
      if (el) {
        el.checked = v;
        const card = el.closest?.('.wcu-host-card');
        if (card) card.dataset.checked = v ? 'true' : 'false';
      }
    }
    renderPresets();
    if (lastDoctor) renderDoctor(lastDoctor);
    updateDirtyBar();
  });

  applyStaticCopy();

  // Extract one-time pairing secret from fragment and wipe URL immediately.
  const hash = location.hash || '';
  const m = /(?:^#|&)pair=([a-f0-9]{32,128})(?:&|$)/i.exec(hash);
  if (hash) history.replaceState(null, '', '/');
  if (m && m[1]) {
    pairWith(m[1]).catch(err => {
      $('pair-box')?.classList.remove('hidden');
      showStatus(err.message, true);
    });
  } else {
    $('pair-box')?.classList.remove('hidden');
  }
})();
`;
