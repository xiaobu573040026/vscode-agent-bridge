import * as vscode from "vscode";

export interface PanelHost {
  getState(): unknown;
  onMessage(message: Record<string, unknown>): Promise<void>;
  clientConfigs(): Record<string, string>;
}

function nonce(): string {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let out = "";
  for (let i = 0; i < 32; i++) out += chars.charAt(Math.floor(Math.random() * chars.length));
  return out;
}

export function renderHtml(webview: vscode.Webview, host: PanelHost): string {
  const n = nonce();
  const csp = "default-src 'none'; style-src " + webview.cspSource + " 'unsafe-inline'; script-src 'nonce-" + n + "'";
  const boot = JSON.stringify({ configs: host.clientConfigs() }).replace(/</g, "\\u003c");
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
:root{--gap:12px;--radius:10px}
*{box-sizing:border-box}
body{margin:0;padding:14px;font-family:var(--vscode-font-family);font-size:12px;color:var(--vscode-foreground);background:var(--vscode-editor-background)}
h1{font-size:15px;margin:0;font-weight:600}
h2{font-size:11px;margin:0 0 8px;font-weight:600;text-transform:uppercase;letter-spacing:.8px;opacity:.7}
.row{display:flex;gap:var(--gap);align-items:center;flex-wrap:wrap}
.grid{display:grid;grid-template-columns:minmax(280px,1fr) minmax(340px,1.45fr);gap:var(--gap);align-items:start}
@media(max-width:820px){.grid{grid-template-columns:1fr}}
.card{background:var(--vscode-sideBar-background);border:1px solid var(--vscode-panel-border,rgba(128,128,128,.25));border-radius:var(--radius);padding:12px}
.pill{display:inline-flex;align-items:center;gap:6px;padding:2px 9px;border-radius:999px;font-size:11px;border:1px solid transparent}
.pill.on{background:rgba(60,180,110,.16);color:#3cb46e;border-color:rgba(60,180,110,.35)}
.pill.off{background:rgba(160,160,160,.14);color:var(--vscode-descriptionForeground);border-color:rgba(160,160,160,.3)}
.pill.err{background:rgba(220,80,80,.16);color:#e05555;border-color:rgba(220,80,80,.35)}
.kv{display:grid;grid-template-columns:88px 1fr;gap:5px 10px;font-size:11.5px}
.kv div:nth-child(odd){opacity:.6}
.mono{font-family:var(--vscode-editor-font-family,monospace);font-size:11px;word-break:break-all}
button{cursor:pointer;border:1px solid var(--vscode-button-border,transparent);background:var(--vscode-button-secondaryBackground,rgba(128,128,128,.16));color:var(--vscode-button-secondaryForeground,inherit);padding:5px 10px;border-radius:6px;font-size:11.5px;font-family:inherit}
button:hover{background:var(--vscode-button-secondaryHoverBackground,rgba(128,128,128,.28))}
button.primary{background:var(--vscode-button-background);color:var(--vscode-button-foreground)}
input[type=text],input[type=number],select{background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border,rgba(128,128,128,.35));border-radius:5px;padding:4px 7px;font-size:11.5px;font-family:inherit;width:100%}
.switch{position:relative;display:inline-block;width:34px;height:18px;flex:none}
.switch input{opacity:0;width:0;height:0}
.slider{position:absolute;inset:0;background:rgba(128,128,128,.35);border-radius:999px;transition:.15s}
.slider:before{content:"";position:absolute;height:14px;width:14px;left:2px;top:2px;background:#fff;border-radius:50%;transition:.15s}
.switch input:checked+.slider{background:var(--vscode-button-background)}
.switch input:checked+.slider:before{transform:translateX(16px)}
.group{border:1px solid var(--vscode-panel-border,rgba(128,128,128,.2));border-radius:8px;margin-bottom:8px;overflow:hidden}
.group>header{display:flex;align-items:center;gap:8px;padding:7px 10px;background:rgba(128,128,128,.08)}
.group>header .name{font-weight:600;font-size:12px}
.group>header .count{opacity:.55;font-size:11px}
.tool{display:grid;grid-template-columns:1fr auto;gap:8px;padding:7px 10px;border-top:1px solid var(--vscode-panel-border,rgba(128,128,128,.14))}
.t-name{font-family:var(--vscode-editor-font-family,monospace);font-size:11.5px;font-weight:600}
.t-desc{opacity:.64;font-size:11px;margin-top:2px;line-height:1.45;max-height:2.9em;overflow:hidden}
.t-stat{font-size:10.5px;opacity:.55;margin-top:3px;font-family:var(--vscode-editor-font-family,monospace)}
.danger{color:#e05555;font-size:10px;border:1px solid rgba(220,80,80,.4);border-radius:4px;padding:0 4px;margin-left:6px}
table{width:100%;border-collapse:collapse;font-size:11px}
th,td{text-align:left;padding:3px 6px;border-bottom:1px solid rgba(128,128,128,.14)}
th{opacity:.6;font-weight:500}
td.ok{color:#3cb46e}td.bad{color:#e05555}
.scroll{max-height:230px;overflow:auto}
.muted{opacity:.6}
.sep{height:1px;background:rgba(128,128,128,.2);margin:10px 0}
.field{display:flex;align-items:center;gap:8px;margin-bottom:7px}
.field label{flex:1;font-size:11.5px}
.field .ctl{width:150px;flex:none}
</style>
</head>
<body>
<div class="row" style="justify-content:space-between;margin-bottom:12px">
  <div><h1>VSCode Agent Bridge</h1><div class="muted" id="sub" style="font-size:11px;margin-top:3px">loading…</div></div>
  <div class="row">
    <button id="btn-restart" class="primary">重启服务</button>
    <button id="btn-stop">停止</button>
    <button id="btn-settings">设置</button>
  </div>
</div>
<div class="grid">
  <div>
    <div class="card" style="margin-bottom:var(--gap)">
      <h2>状态</h2><div class="kv" id="status"></div>
      <div class="sep"></div><h2>传输</h2><div id="transports"></div>
    </div>
    <div class="card" style="margin-bottom:var(--gap)"><h2>安全</h2><div id="security"></div></div>
    <div class="card"><h2>接入配置</h2><div class="muted" style="margin-bottom:7px">点按钮复制到剪贴板</div><div class="row" id="configs"></div></div>
  </div>
  <div class="card">
    <div class="row" style="justify-content:space-between;margin-bottom:8px"><h2 style="margin:0">工具</h2><span class="muted" id="toolmeta"></span></div>
    <div id="tools"></div>
  </div>
</div>
<div class="card" style="margin-top:var(--gap)">
  <div class="row" style="justify-content:space-between;margin-bottom:8px"><h2 style="margin:0">审计日志</h2><button id="btn-clearAudit">清空</button></div>
  <div class="scroll"><table id="audit"><thead><tr><th>时间</th><th>客户端</th><th>工具</th><th>耗时</th><th>结果</th></tr></thead><tbody></tbody></table></div>
</div>
<script nonce="${n}">
const vscode = acquireVsCodeApi();
const BOOT = ${boot};
let STATE = null;
const GROUPS = {sense:"感知 sense", edit:"编辑 edit", run:"运行 run", collaborate:"协同 collaborate"};
function el(id){return document.getElementById(id);}
function esc(s){
  s = String(s === null || s === undefined ? "" : s);
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s.charAt(i);
    if (c === "&") out += "&amp;";
    else if (c === "<") out += "&lt;";
    else if (c === ">") out += "&gt;";
    else if (c === String.fromCharCode(34)) out += "&quot;";
    else out += c;
  }
  return out;
}
function ago(t){ if(!t) return "-"; const d = Date.now()-t; if(d<1000) return "now"; if(d<60000) return Math.round(d/1000)+"s"; if(d<3600000) return Math.round(d/60000)+"m"; return Math.round(d/3600000)+"h"; }
function fmtMs(ms){ return ms<1000 ? ms+"ms" : (ms/1000).toFixed(1)+"s"; }
function sw(kind, value, checked, extra){
  return "<label class=\"switch\"><input type=\"checkbox\" data-"+kind+"=\""+esc(value)+"\" "+(checked?"checked":"")+" "+(extra||"")+"><span class=\"slider\"></span></label>";
}
function render(){
  const s = STATE;
  if (!s) return;
  // Repainting the whole body every 5s used to steal the caret from the port
  // field mid-typing, so remember where it was and put it back.
  const active = document.activeElement;
  const focusId = active && active.id ? active.id : null;
  const selStart = active && typeof active.selectionStart === "number" ? active.selectionStart : null;
  const selEnd = active && typeof active.selectionEnd === "number" ? active.selectionEnd : null;
  el("sub").textContent = "v"+s.version+" · VS Code "+s.vscodeVersion+" · pid "+s.processId+" · up "+ago(Date.now()-s.uptimeMs);
  const st = s.running === "running" ? "<span class=\"pill on\">运行中</span>" : (s.running === "error" ? "<span class=\"pill err\">错误</span>" : "<span class=\"pill off\">已停止</span>");
  el("status").innerHTML = [
    "<div>状态</div><div>"+st+(s.error ? " <span class=\"muted\">"+esc(s.error)+"</span>" : "")+"</div>",
    "<div>工作区</div><div class=\"mono\">"+esc(s.workspace || "(无)")+"</div>",
    "<div>调用</div><div>"+s.totals.calls+" 次 · 失败 "+s.totals.errors+"</div>"
  ].join("");
  const t = s.transports;
  el("transports").innerHTML = [
    "<div class=\"field\"><label>命名管道</label><div class=\"ctl\">"+sw("tp","pipe",t.pipe.enabled)+"</div></div>",
    "<div class=\"mono muted\" style=\"margin:-2px 0 8px\">"+esc(t.pipe.address||"-")+" · 连接 "+t.pipe.connections+"</div>",
    "<div class=\"field\"><label>HTTP (streamable)</label><div class=\"ctl\">"+sw("tp","http",t.http.enabled)+"</div></div>",
    "<div class=\"mono muted\" style=\"margin:-2px 0 8px\">"+esc(t.http.address||"未启用")+" · 连接 "+t.http.connections+"</div>",
    "<div class=\"field\"><label>HTTP 端口</label><div class=\"ctl\"><input type=\"number\" id=\"httpPort\" value=\""+(s.security.port||3921)+"\"></div></div>"
  ].join("");
  const sec = s.security;
  el("security").innerHTML = [
    "<div class=\"field\"><label>审批模式</label><div class=\"ctl\"><select id=\"approvalMode\">",
    ["always","destructive-only","never"].map(function(m){ return "<option value=\""+m+"\" "+(sec.approvalMode===m?"selected":"")+">"+m+"</option>"; }).join(""),
    "</select></div></div>",
    "<div class=\"field\"><label>仅限工作区路径</label><div class=\"ctl\">"+sw("cfg","workspaceOnly",sec.workspaceOnly)+"</div></div>",
    "<div class=\"muted\" style=\"margin-top:6px\">HTTP token: "+(sec.tokenSet?"已设置":"未设置")+"</div>",
    "<div class=\"muted\" style=\"margin-top:3px\">命令白名单: "+esc((sec.allowlist||[]).join(", ")||"(空)")+"</div>"
  ].join("");
  const cfgNames = [["mcpStdio","MCP stdio"],["mcpHttp","MCP HTTP"],["cli","CLI 示例"],["rawPipe","管道路径"]];
  el("configs").innerHTML = cfgNames.map(function(p){ return "<button data-cfg=\""+p[0]+"\">"+p[1]+"</button>"; }).join("");
  const byGroup = {};
  s.tools.forEach(function(x){ (byGroup[x.group] = byGroup[x.group] || []).push(x); });
  el("tools").innerHTML = Object.keys(GROUPS).map(function(g){
    const list = byGroup[g] || [];
    const groupOn = list.length ? list[0].enabled : false;
    return "<div class=\"group\"><header><span class=\"name\">"+GROUPS[g]+"</span><span class=\"count\">"+list.length+" 个</span><span style=\"flex:1\"></span>"+sw("group",g,groupOn)+"</header>"
      + list.map(function(x){
          return "<div class=\"tool\"><div><div class=\"t-name\">"+esc(x.name)+(x.dangerous?"<span class=\"danger\">危险</span>":"")+"</div>"
            + "<div class=\"t-desc\">"+esc(x.description)+"</div>"
            + "<div class=\"t-stat\">"+x.stat.calls+" 次 · 失败 "+x.stat.errors+" · avg "+fmtMs(x.stat.avgMs)+" · p95 "+fmtMs(x.stat.p95Ms)+"</div></div>"
            + sw("tool",x.name,x.enabled) + "</div>";
        }).join("")
      + "</div>";
  }).join("");
  el("toolmeta").textContent = s.tools.filter(function(x){ return x.enabled; }).length + "/" + s.tools.length + " 已启用";
  const tb = el("audit").querySelector("tbody");
  tb.innerHTML = (s.audit||[]).map(function(a){
    return "<tr><td class=\"mono\">"+new Date(a.at).toTimeString().slice(0,8)+"</td><td class=\"mono\">"+esc(a.client)+"</td><td class=\"mono\">"+esc(a.tool)+"</td><td class=\"mono\">"+a.durationMs+"ms</td><td class=\""+(a.ok?"ok":"bad")+"\">"+(a.ok?"ok":"fail")+"</td></tr>";
  }).join("") || "<tr><td colspan=\"5\" class=\"muted\">暂无调用</td></tr>";
  if (focusId) {
    const again = el(focusId);
    if (again) {
      again.focus();
      if (selStart !== null && typeof again.setSelectionRange === "function") {
        try { again.setSelectionRange(selStart, selEnd === null ? selStart : selEnd); } catch (_) {}
      }
    }
  }
}
document.addEventListener("change", function(e){
  const t = e.target;
  if (t.dataset.tp) vscode.postMessage({type:"setConfig", key:"transport."+t.dataset.tp, value:t.checked});
  else if (t.dataset.group) vscode.postMessage({type:"toggleGroup", group:t.dataset.group, enabled:t.checked});
  else if (t.dataset.tool) vscode.postMessage({type:"toggleTool", tool:t.dataset.tool, enabled:t.checked});
  else if (t.dataset.cfg) vscode.postMessage({type:"setConfig", key:"security."+t.dataset.cfg, value:t.checked});
  else if (t.id === "approvalMode") vscode.postMessage({type:"setConfig", key:"security.approvalMode", value:t.value});
  else if (t.id === "httpPort") vscode.postMessage({type:"setConfig", key:"http.port", value:Number(t.value)||3921});
});
document.addEventListener("click", function(e){
  const t = e.target;
  if (t.dataset.cfg) vscode.postMessage({type:"copy", text:BOOT.configs[t.dataset.cfg]||""});
  else if (t.id === "btn-restart") vscode.postMessage({type:"restart"});
  else if (t.id === "btn-stop") vscode.postMessage({type:"stop"});
  else if (t.id === "btn-settings") vscode.postMessage({type:"openConfig"});
  else if (t.id === "btn-clearAudit") vscode.postMessage({type:"clearAudit"});
});
let LAST = "";
window.addEventListener("message", function(e){
  const m = e.data;
  if (m && m.type === "state") {
    // Skip repaints when nothing changed; the 5s poll mostly reports the same snapshot.
    const sig = JSON.stringify(m.payload);
    if (sig === LAST) return;
    LAST = sig;
    STATE = m.payload;
    render();
  }
});
vscode.postMessage({type:"ready"});
</script>
</body>
</html>`;
}

export class ControlPanel {
  static show(existing: ControlPanel | undefined, host: PanelHost): ControlPanel {
    // A closed panel must never be revealed again: VS Code throws "Webview is
    // disposed" and the panel stays broken until the window reloads.
    if (existing && !existing.disposed) {
      try {
        existing.refresh();
        existing.panel.reveal();
        return existing;
      } catch {
        // The old webview is unrecoverable; dispose it so its 5s refresh timer
        // does not keep posting into a dead panel while we build a new one.
        existing.dispose();
      }
    }
    return new ControlPanel(host);
  }

  private panel: vscode.WebviewPanel;
  private disposables: vscode.Disposable[] = [];
  private timer?: ReturnType<typeof setInterval>;
  private disposed = false;

  private constructor(private host: PanelHost) {
    this.panel = vscode.window.createWebviewPanel("vsab.control", "Agent Bridge", vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
    });
    this.panel.webview.html = renderHtml(this.panel.webview, host);

    this.panel.webview.onDidReceiveMessage(
      async (message: Record<string, unknown>) => {
        if (message.type === "ready") {
          this.refresh();
          return;
        }
        await this.host.onMessage(message);
      },
      undefined,
      this.disposables,
    );

    this.timer = setInterval(() => this.refresh(), 5000);

    this.panel.onDidDispose(
      () => {
        this.disposed = true;
        if (this.timer) clearInterval(this.timer);
        for (const d of this.disposables) d.dispose();
        this.disposables = [];
      },
      undefined,
      this.disposables,
    );
  }

  dispose(): void {
    this.panel.dispose();
  }

  refresh(): void {
    if (this.disposed) return;
    try {
      const posted = this.panel.webview.postMessage({ type: "state", payload: this.host.getState() });
      // A webview that is going away rejects the post; never let it become an
      // unhandled rejection in the extension host.
      if (posted && typeof posted.then === "function") void posted.then(undefined, () => undefined);
    } catch {
      this.disposed = true;
    }
  }
}
