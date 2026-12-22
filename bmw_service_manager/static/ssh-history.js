"use strict";
// Read and write the head unit's service history over SSH. Loaded for every build (meta.page_scripts in web.py).
// Boostbook never opens the head unit's developer shell: enable it with the Bavarian SSH Client first, engine
// running, then read or write here. Uses app.js's globals ($, api, busy, show, log, askErase, records, writeBody,
// escapeHtml, showHeadUnitRead, clearHeadUnitRead).
(() => {
  const BAVARIAN = "the Bavarian SSH Client";
  const count = (n) => (n === 1 ? "1 record" : `${n} records`);

  // Shared SSH connection fields (address + password), used by both the read and the write.
  const sshConn = () => ({
    ssh_host: $("#ssh-host").value.trim(),
    ssh_password: $("#ssh-password").value,
  });

  // Another head unit than the known one answers: say so, and go on only when the user accepts it.
  const keyPanel = document.createElement("div");
  keyPanel.id = "ssh-new-head-unit";
  keyPanel.className = "confirm-panel";
  keyPanel.setAttribute("role", "alertdialog");
  keyPanel.setAttribute("aria-labelledby", "ssh-new-title");
  keyPanel.hidden = true;
  keyPanel.innerHTML = `<strong id="ssh-new-title">A different head unit answers</strong>
    <p id="ssh-new-text"></p>
    <div class="row"><button id="ssh-new-accept" class="secondary">Accept this head unit</button>
      <button id="ssh-new-cancel" class="secondary">Cancel</button></div>`;
  let accept = null;
  document.body.appendChild(keyPanel);
  $("#ssh-new-cancel").addEventListener("click", () => { keyPanel.hidden = true; });
  $("#ssh-new-accept").addEventListener("click", (e) => accept(e));

  async function withHeadUnit(button, out, fn) {
    keyPanel.hidden = true;
    try { await fn(); } catch (err) {
      const other = err.data?.new_head_unit;
      if (other?.fingerprint) {
        $("#ssh-new-text").textContent = `${err.message} Its key: ${other.fingerprint}`;
        out.after(keyPanel);
        keyPanel.hidden = false;
        accept = (e) => busy(e.target, async () => {
          await api("/api/ssh/trust", { ssh_host: other.host, fingerprint: other.fingerprint });
          log(`Accepted the head unit at ${other.host} (${other.fingerprint}).`);
          keyPanel.hidden = true;
          await busy(button, () => withHeadUnit(button, out, fn), out);
        }, out);
      }
      throw err;
    }
  }

  // ---- Read over SSH, in the read box -------------------------------------------------------------------
  const readBox = document.querySelector(".read-box");
  const readPart = document.createElement("div");
  readPart.className = "ssh-history-read";
  readPart.innerHTML = `
    <div class="row">
      <button id="ssh-read" class="secondary">Read from the head unit over SSH</button>
    </div>
    <div class="row">
      <label>Head unit SSH address <input id="ssh-host" placeholder="e.g. 169.254.199.99" size="16" autocomplete="off" spellcheck="false"></label>
      <label>SSH password <input id="ssh-password" type="password" size="16" autocomplete="off" spellcheck="false"></label>
    </div>
    <p class="muted small">Copies the head unit's own service history file over SSH and shows it here. First enable
      the head unit's developer shell with ${BAVARIAN}, with the engine running (the gateway sleeps otherwise):
      Boostbook does not open it. The address and password are your car's own \u2014 nothing is built in. Read-only:
      one file is copied, nothing on the head unit changes.</p>`;
  readBox.insertBefore(readPart, $("#read-output"));

  $("#ssh-read").addEventListener("click", (e) => busy(e.target, () => withHeadUnit(e.target, $("#read-output"), async () => {
    clearHeadUnitRead();
    show($("#read-output"), ["Reading the head unit's history over SSH\u2026"]);
    showHeadUnitRead(await api("/api/ssh/read", { ...sshConn(), vin: $("#vin").value.trim() }));
  }), $("#read-output")));

  // ---- Write over SSH, in the write section --------------------------------------------------------------
  const writeRow = $("#write").closest(".row");
  const sshWriteRow = document.createElement("div");
  sshWriteRow.className = "row";
  sshWriteRow.innerHTML = `<button id="ssh-write" class="danger">Write to head unit over SSH</button>
    <span class="tag">Experimental: not yet tried on a car</span>
    <span class="muted small">Replaces the head unit's whole history with the list above. It is read first, and you are asked before anything changes.</span>`;
  writeRow.after(sshWriteRow);
  const sshWriteOut = document.createElement("pre");
  sshWriteOut.id = "ssh-write-output";
  sshWriteOut.className = "output";
  sshWriteOut.hidden = true;
  sshWriteRow.after(sshWriteOut);

  const writeRequest = () => ({ ...writeBody(), ...sshConn() });

  $("#ssh-write").addEventListener("click", (e) => busy(e.target, () => withHeadUnit(e.target, sshWriteOut, async () => {
    $("#erase-confirm").hidden = true;
    if (!records.length) { show(sshWriteOut, ['<span class="err">There are no records to write.</span>']); return; }
    show(sshWriteOut, ["Reading what the head unit holds now\u2026"]);
    const { plan } = await api("/api/ssh/write/check", writeRequest());
    show(sshWriteOut, [`On the head unit now: ${count(plan.on_car)}. In the list above: ${count(plan.to_write)}. Nothing has been written.`]);
    askWrite(plan);
  }), sshWriteOut));

  function askWrite(plan) {
    const fewer = plan.on_car - plan.to_write;
    const parts = [`On the head unit now: <strong id="ssh-on-car">${count(plan.on_car)}</strong>. About to be written: <strong id="ssh-to-write">${count(plan.to_write)}</strong>.`];
    if (fewer > 0) parts.push(`<span class="err" id="ssh-fewer">The head unit will hold ${fewer} fewer ${fewer === 1 ? "record" : "records"} than it does now.</span>`);
    if (plan.not_in_list) parts.push(`${count(plan.not_in_list)} on the head unit ${plan.not_in_list === 1 ? "isn't" : "aren't"} in the list above and will be gone from the car, dealer entries too.`);
    parts.push(plan.empty ? "The history file on the head unit is empty, which is unusual: there is nothing to keep a copy of."
      : "The whole history is replaced. A copy of it is saved on this computer first, and Import JSON reads that copy back.");
    let extra = null;
    if (plan.empty) {
      extra = document.createElement("label");
      extra.innerHTML = '<input type="checkbox" id="ssh-allow-empty"> The history on the head unit is empty: write to it anyway';
    }
    askErase({
      title: plan.empty ? "Write to an empty service history?" : undefined,
      html: parts.join("<br>"),
      go: plan.empty ? "Write" : undefined,
      extra,
      onGo: (e) => busy(e.target, () => withHeadUnit(e.target, sshWriteOut, () => write(plan)), sshWriteOut),
    });
    const box = $("#ssh-allow-empty");
    if (box) {
      $("#erase-go").disabled = true;
      box.addEventListener("change", () => { $("#erase-go").disabled = !box.checked; });
    }
  }

  async function write(plan) {
    const allowEmpty = $("#ssh-allow-empty")?.checked === true;
    $("#erase-confirm").hidden = true;
    show(sshWriteOut, ["Writing the head unit's history over SSH. Keep the engine running and the cable in\u2026"]);
    const { steps, backup, written, bytes } = await api("/api/ssh/write",
      { ...writeRequest(), seen: plan.seen, replacement: plan.replacement, allow_empty: allowEmpty });
    const lines = steps.map((s) => `${s.ok ? "OK  " : '<span class="err">FAIL</span>'} ${escapeHtml(s.label)}: ${escapeHtml(s.detail)}`);
    lines.push(`Wrote ${bytes} bytes and read them back: the head unit now holds ${count(written)}. Wait a minute before switching the ignition off, then restart the head unit (or switch the ignition off and on) for its Service history screen to read the file again.`);
    lines.push(plan.empty ? `The file was empty before; a note of that is saved: ${escapeHtml(backup.log)}`
      : `The history as it was is saved on this computer: ${escapeHtml(backup.json)} (Import JSON reads it back), and as raw bytes: ${escapeHtml(backup.file)}`);
    show(sshWriteOut, lines);
    for (const s of steps) log(`${s.ok ? "OK  " : "FAIL"} ${s.label}: ${s.detail}`);
    log(`Head unit's history saved before the SSH write: ${Object.values(backup).join(", ")}`);
  }
})();
