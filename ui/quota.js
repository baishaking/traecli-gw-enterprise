"use strict";
(() => {
  const YI = 1e8;
  const $ = (id) => document.getElementById(id);
  let currentOptions = {};
  let busy = false;

  function yiFromTokens(n) {
    const v = Number(n) || 0;
    if (v <= 0) return "";
    return String(Number((v / YI).toFixed(4)));
  }

  function tokensFromYi(s) {
    const t = String(s ?? "").trim();
    if (!t) return 0;
    const v = Number(t);
    if (!Number.isFinite(v) || v <= 0) return 0;
    return Math.round(v * YI);
  }

  function addRow(key = "", limitTokens = 0) {
    const tr = document.createElement("tr");
    const tdKey = document.createElement("td");
    const inpKey = document.createElement("input");
    inpKey.type = "text";
    inpKey.className = "accKey";
    inpKey.placeholder = "uid 或邮箱";
    inpKey.value = key;
    tdKey.appendChild(inpKey);
    const tdLim = document.createElement("td");
    const inpLim = document.createElement("input");
    inpLim.type = "number";
    inpLim.min = "0";
    inpLim.step = "0.01";
    inpLim.className = "accLimit";
    inpLim.placeholder = "0";
    inpLim.value = limitTokens > 0 ? yiFromTokens(limitTokens) : "";
    tdLim.appendChild(inpLim);
    const tdDel = document.createElement("td");
    const del = document.createElement("button");
    del.type = "button";
    del.textContent = "删除";
    del.className = "del";
    del.addEventListener("click", () => tr.remove());
    tdDel.appendChild(del);
    tr.append(tdKey, tdLim, tdDel);
    $("accountsBody").appendChild(tr);
  }

  function setStatus(msg, isErr) {
    const el = $("status");
    el.textContent = msg;
    el.className = isErr ? "status err" : "status ok";
  }

  async function load() {
    await magpie.ready;
    const opts = (await magpie.options.get()) || {};
    currentOptions = opts;
    const q = opts.quota && typeof opts.quota === "object" ? opts.quota : {};
    $("enabled").checked = q.enabled !== false;
    $("limitTokens").value = q.limitTokens > 0 ? yiFromTokens(q.limitTokens) : "";
    const acc = q.accounts && typeof q.accounts === "object" ? q.accounts : {};
    for (const [k, v] of Object.entries(acc)) addRow(k, Number(v?.limitTokens) || 0);
    if (!Object.keys(acc).length) addRow();
    const sel = $("resetDay");
    for (let d = 1; d <= 31; d++) {
      const o = document.createElement("option");
      o.value = String(d);
      o.textContent = String(d);
      sel.appendChild(o);
    }
    sel.value = String(q.resetDay >= 1 && q.resetDay <= 31 ? q.resetDay : 1);
    $("resetTime").value = /^\d{1,2}:\d{2}$/.test(q.resetTime || "") ? q.resetTime.padStart(5, "0") : "00:00";
    $("timezone").value = q.timezone || "Asia/Shanghai";
  }

  function collect() {
    const accounts = {};
    for (const tr of $("accountsBody").querySelectorAll("tr")) {
      const key = tr.querySelector(".accKey").value.trim();
      const lim = tokensFromYi(tr.querySelector(".accLimit").value);
      if (!key) continue;
      if (lim > 0) accounts[key] = { limitTokens: lim };
    }
    const time = $("resetTime").value.trim();
    return {
      enabled: $("enabled").checked,
      limitTokens: tokensFromYi($("limitTokens").value),
      accounts,
      resetDay: Number($("resetDay").value) || 1,
      resetTime: /^\d{2}:\d{2}$/.test(time) ? time : "00:00",
      timezone: $("timezone").value.trim() || "Asia/Shanghai",
    };
  }

  async function save() {
    if (busy) return;
    busy = true;
    $("save").disabled = true;
    try {
      const opts = (await magpie.options.get()) || currentOptions || {};
      const next = { ...opts, quota: collect() };
      const saved = await magpie.options.set(next);
      currentOptions = saved || next;
      setStatus("已保存 " + new Date().toLocaleTimeString(), false);
    } catch (e) {
      setStatus("保存失败：" + (e?.message || e), true);
    } finally {
      busy = false;
      $("save").disabled = false;
    }
  }

  $("addAccount").addEventListener("click", () => addRow());
  $("save").addEventListener("click", save);
  load().catch((e) => setStatus("加载失败：" + (e?.message || e), true));
})();
