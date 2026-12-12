/* Keys: behaviour for the component library. No dependencies. Auto-starts on load.
   Rules it follows: nothing animates on first paint, keyboard actions do not animate,
   menus open instantly and fade out, reduced motion keeps only short fades. */
(function () {
  "use strict";
  var doc = document, root = doc.documentElement;
  var reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
  var EASE = "cubic-bezier(0.23, 1, 0.32, 1)";
  var Keys = (window.Keys = window.Keys || {});

  function all(sel, el) { return Array.prototype.slice.call((el || doc).querySelectorAll(sel)); }
  function emit(el, name, detail) { el.dispatchEvent(new CustomEvent(name, { bubbles: true, detail: detail || {} })); }
  function motion(el, frames, duration, fill, delay) {
    if (reduce.matches) {
      frames = frames.map(function (f) { return { opacity: f.opacity === undefined ? 1 : f.opacity }; });
      duration = Math.min(duration, 150); delay = 0;
    }
    return el.animate(frames, { duration: duration, easing: EASE, fill: fill || "none", delay: delay || 0 });
  }
  Keys.timeScale = 1; /* tests slow the clock; timers follow */
  function later(fn, ms) { return setTimeout(fn, ms * Keys.timeScale); }
  /* thock: mark an element so its CSS seat animation plays once, for a real change only */
  function thock(el, ms) {
    if (reduce.matches) return;
    el.removeAttribute("data-thock"); void el.offsetWidth; el.setAttribute("data-thock", "");
    clearTimeout(el._thock); el._thock = setTimeout(function () { el.removeAttribute("data-thock"); }, ms);
  }
  doc.addEventListener("change", function (e) { var t = e.target; if (t && t.matches && t.matches(".switch input, .check input, .radio input")) thock(t, 260); });
  function stopAnims(el) { el.getAnimations().forEach(function (a) { a.cancel(); }); }

  /* ---------- sliding marker shared by the switch and the tabs ---------- */
  function place(marker, target, animate) {
    if (!target) { marker.hidden = true; return; }
    marker.hidden = false;
    if (!animate) marker.style.transitionDuration = "0ms";
    marker.style.width = target.offsetWidth + "px";
    marker.style.transform = "translateX(" + target.offsetLeft + "px)";
    if (!animate) { void marker.offsetWidth; marker.style.transitionDuration = ""; }
  }

  /* ---------- radio groups: .seg and .tiles ---------- */
  function initGroup(g) {
    if (g.dataset.keysReady) return; g.dataset.keysReady = "1";
    var isSeg = g.classList.contains("seg"), thumb = null;
    function items() { return all('[role="radio"]', g); }
    function current() { return g.querySelector('[role="radio"][aria-checked="true"]'); }
    function select(btn, viaKey) {
      if (!btn || btn.disabled || btn.getAttribute("aria-checked") === "true") return;
      items().forEach(function (b) { b.setAttribute("aria-checked", b === btn ? "true" : "false"); b.tabIndex = b === btn ? 0 : -1; });
      if (thumb) { place(thumb, btn, !viaKey); if (!viaKey) thock(thumb, 280); }
      emit(g, "change", { value: btn.dataset.value || btn.textContent.trim(), viaKey: !!viaKey });
    }
    items().forEach(function (b) { b.tabIndex = b.getAttribute("aria-checked") === "true" ? 0 : -1; });
    if (isSeg) {
      thumb = doc.createElement("span"); thumb.className = "seg-thumb"; thumb.setAttribute("aria-hidden", "true");
      g.insertBefore(thumb, g.firstChild);
      place(thumb, current(), false);
      if (window.ResizeObserver) new ResizeObserver(function () { place(thumb, current(), false); }).observe(g);
    }
    g.addEventListener("click", function (e) { var b = e.target.closest('[role="radio"]'); if (b && g.contains(b)) select(b, false); });
    g.addEventListener("keydown", function (e) {
      var list = items(), i = list.indexOf(doc.activeElement), n = -1;
      if (e.key === "ArrowRight" || e.key === "ArrowDown") n = (i + 1) % list.length;
      else if (e.key === "ArrowLeft" || e.key === "ArrowUp") n = (i - 1 + list.length) % list.length;
      else if (e.key === "Home") n = 0; else if (e.key === "End") n = list.length - 1;
      if (n < 0) return;
      e.preventDefault(); list[n].focus(); select(list[n], true);
    });
    g.select = function (value) { var b = items().filter(function (x) { return (x.dataset.value || x.textContent.trim()) === value; })[0]; select(b, true); };
  }

  /* ---------- tabs: the line slides, panels move in the direction of travel ---------- */
  function initTabs(t) {
    if (t.dataset.keysReady) return; t.dataset.keysReady = "1";
    var list = t.querySelector('[role="tablist"]'), tabs = all('[role="tab"]', list), wrap = t.querySelector(".tab-panels"), panels = all('[role="tabpanel"]', wrap);
    var line = doc.createElement("span"); line.className = "tab-line"; line.setAttribute("aria-hidden", "true"); list.appendChild(line);
    var cur = 0; tabs.forEach(function (b, i) { if (b.getAttribute("aria-selected") === "true") cur = i; });
    tabs.forEach(function (b, i) { b.setAttribute("aria-selected", i === cur ? "true" : "false"); b.tabIndex = i === cur ? 0 : -1; });
    panels.forEach(function (p, i) { p.hidden = i !== cur; });
    place(line, tabs[cur], false);
    if (window.ResizeObserver) new ResizeObserver(function () { place(line, tabs[cur], false); }).observe(list);
    function show(i, animate) {
      if (i === cur || !tabs[i]) return;
      var from = panels[cur], to = panels[i], dir = i > cur ? 1 : -1, h0 = wrap.offsetHeight;
      tabs.forEach(function (b, j) { b.setAttribute("aria-selected", j === i ? "true" : "false"); b.tabIndex = j === i ? 0 : -1; });
      cur = i; place(line, tabs[i], animate);
      stopAnims(wrap);
      panels.forEach(function (p) { stopAnims(p); p.classList.remove("leaving"); p.hidden = p !== to && p !== from; });
      if (!animate) { from.hidden = true; emit(t, "change", { index: i }); return; }
      from.classList.add("leaving");
      var h1 = wrap.offsetHeight;
      /* the old panel leaves first, then the new one arrives; a shrinking area waits for the old text to go */
      if (h0 !== h1 && !reduce.matches) wrap.animate([{ height: h0 + "px" }, { height: h1 + "px" }], { duration: 260, easing: EASE, delay: h1 < h0 ? 90 : 0, fill: "backwards" });
      motion(to, [{ opacity: 0, transform: "translateX(" + 12 * dir + "px)" }, { opacity: 1, transform: "translateX(0)" }], 240, "backwards", 80);
      var out = motion(from, [{ opacity: 1, transform: "translateX(0)" }, { opacity: 0, transform: "translateX(" + -8 * dir + "px)" }], 100, "forwards");
      out.onfinish = function () { from.hidden = true; from.classList.remove("leaving"); out.cancel(); };
      emit(t, "change", { index: i });
    }
    list.addEventListener("click", function (e) { var b = e.target.closest('[role="tab"]'); if (b) show(tabs.indexOf(b), true); });
    list.addEventListener("keydown", function (e) {
      var n = -1;
      if (e.key === "ArrowRight") n = (cur + 1) % tabs.length; else if (e.key === "ArrowLeft") n = (cur - 1 + tabs.length) % tabs.length;
      else if (e.key === "Home") n = 0; else if (e.key === "End") n = tabs.length - 1;
      if (n < 0) return;
      e.preventDefault(); show(n, false); tabs[n].focus();
    });
  }

  /* ---------- select and dropdown menus ---------- */
  var openMenu = null;
  function menuItems(m) { return all('[role="option"], [role="menuitem"]', m); }
  function setActive(m, item) { menuItems(m).forEach(function (x) { if (x === item) x.setAttribute("data-active", ""); else x.removeAttribute("data-active"); }); }
  function closeMenu(instant) {
    if (!openMenu) return;
    var m = openMenu.menu, btn = openMenu.btn; openMenu = null;
    btn.setAttribute("aria-expanded", "false");
    if (instant) { m.hidden = true; return; }
    var a = m.animate(reduce.matches ? [{ opacity: 1 }, { opacity: 0 }] : [{ opacity: 1, transform: "translateY(0) scale(1)" }, { opacity: 0, transform: "translateY(-4px) scale(0.98)" }], { duration: 120, easing: "ease-out", fill: "forwards" });
    a.onfinish = function () { m.hidden = true; a.cancel(); };
  }
  function openMenuFor(host, viaKey) {
    closeMenu(true);
    var m = host.querySelector(".menu"), btn = host.querySelector("[aria-haspopup]");
    stopAnims(m); m.hidden = false; btn.setAttribute("aria-expanded", "true");
    openMenu = { menu: m, btn: btn, host: host };
    /* a pointer has not chosen a row yet; only the keyboard starts on one */
    setActive(m, viaKey ? m.querySelector('[aria-selected="true"]') || menuItems(m)[0] : null);
    /* the sheet drops out of the button that was pressed; the keyboard gets it at once */
    if (!viaKey) motion(m, [{ opacity: 0, transform: "translateY(-8px) scale(0.96)" }, { opacity: 1, transform: "translateY(0) scale(1)" }], 180);
  }
  function choose(item) {
    var host = openMenu.host, value = item.dataset.value || item.textContent.trim();
    if (host.classList.contains("select")) {
      menuItems(openMenu.menu).forEach(function (x) { x.setAttribute("aria-selected", x === item ? "true" : "false"); });
      var label = host.querySelector(".select-value"); if (label) label.textContent = item.dataset.label || item.textContent.trim();
      host.dataset.value = value; emit(host, "change", { value: value });
    } else emit(host, "action", { value: value });
    var btn = openMenu.btn; closeMenu(false); btn.focus({ preventScroll: true });
  }
  doc.addEventListener("click", function (e) {
    var btn = e.target.closest("[aria-haspopup]");
    if (btn && btn.closest(".select, .dropdown")) { if (openMenu && openMenu.btn === btn) closeMenu(false); else openMenuFor(btn.closest(".select, .dropdown")); return; }
    var item = openMenu && e.target.closest('[role="option"], [role="menuitem"]');
    if (item && openMenu.menu.contains(item)) choose(item);
  });
  doc.addEventListener("pointerdown", function (e) { if (openMenu && !openMenu.host.contains(e.target)) closeMenu(false); });
  doc.addEventListener("pointermove", function (e) {
    if (!openMenu || !e.target.closest) return;
    var item = e.target.closest('[role="option"], [role="menuitem"]');
    if (item && openMenu.menu.contains(item)) setActive(openMenu.menu, item); else if (!openMenu.menu.contains(e.target)) setActive(openMenu.menu, null);
  });
  doc.addEventListener("keydown", function (e) {
    if (!openMenu) {
      var b = doc.activeElement && doc.activeElement.closest && doc.activeElement.closest("[aria-haspopup]");
      if (b && b.closest(".select, .dropdown") && (e.key === "ArrowDown" || e.key === "ArrowUp")) { e.preventDefault(); openMenuFor(b.closest(".select, .dropdown"), true); }
      return;
    }
    var list = menuItems(openMenu.menu), i = list.indexOf(openMenu.menu.querySelector("[data-active]"));
    if (e.key === "ArrowDown") { e.preventDefault(); setActive(openMenu.menu, list[Math.min(list.length - 1, i + 1)]); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setActive(openMenu.menu, list[i < 0 ? list.length - 1 : Math.max(0, i - 1)]); }
    else if (e.key === "Home") { e.preventDefault(); setActive(openMenu.menu, list[0]); }
    else if (e.key === "End") { e.preventDefault(); setActive(openMenu.menu, list[list.length - 1]); }
    else if (e.key === "Enter" || e.key === " ") { e.preventDefault(); if (list[i]) choose(list[i]); }
    else if (e.key === "Escape") { var btn = openMenu.btn; closeMenu(true); btn.focus({ preventScroll: true }); }
    else if (e.key === "Tab") closeMenu(true);
  });

  /* ---------- tooltips: the first one waits, its neighbours are instant ---------- */
  var tip = null, tipFor = null, tipTimer = 0, tipShown = false, lastHide = -1e9;
  function showTip(t, instant) {
    if (!tip) { tip = doc.createElement("div"); tip.className = "tip"; tip.setAttribute("role", "tooltip"); tip.hidden = true; doc.body.appendChild(tip); }
    stopAnims(tip); tip.textContent = t.getAttribute("data-tip"); tip.hidden = false;
    var r = t.getBoundingClientRect(), w = tip.offsetWidth, h = tip.offsetHeight, top = r.top - h - 8, side = "top";
    if (top < 8) { top = r.bottom + 8; side = "bottom"; }
    var left = Math.max(8, Math.min(window.innerWidth - w - 8, r.left + r.width / 2 - w / 2));
    tip.dataset.side = side; tip.style.left = Math.round(left) + "px"; tip.style.top = Math.round(top) + "px";
    tipShown = true;
    if (!instant) tip.animate(reduce.matches ? [{ opacity: 0 }, { opacity: 1 }] : [{ opacity: 0, transform: "scale(0.97)" }, { opacity: 1, transform: "scale(1)" }], { duration: 150, easing: "ease-out" });
  }
  function hideTip(instant) {
    clearTimeout(tipTimer); tipFor = null;
    if (!tipShown) return;
    tipShown = false; lastHide = performance.now();
    if (instant) { tip.hidden = true; return; }
    var a = tip.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 100, easing: "ease-out", fill: "forwards" });
    a.onfinish = function () { tip.hidden = true; a.cancel(); };
  }
  doc.addEventListener("pointerover", function (e) {
    if (e.pointerType === "touch") return;
    var t = e.target.closest && e.target.closest("[data-tip]");
    if (t === tipFor) return;
    var warm = tipShown || performance.now() - lastHide < 300;
    if (tipFor) hideTip(!!t);
    if (!t) return;
    tipFor = t; clearTimeout(tipTimer);
    if (warm) showTip(t, true); else tipTimer = later(function () { if (tipFor === t) showTip(t, false); }, 500);
  });
  doc.addEventListener("pointerdown", function () { if (tipFor) hideTip(true); });
  doc.addEventListener("focusin", function (e) { var t = e.target.closest && e.target.closest("[data-tip]"); if (t && e.target.matches(":focus-visible")) { tipFor = t; showTip(t, true); } });
  doc.addEventListener("focusout", function () { if (tipFor) hideTip(true); });
  window.addEventListener("scroll", function () { if (tipFor) hideTip(true); }, true);

  /* ---------- dialogs ---------- */
  doc.addEventListener("click", function (e) {
    var o = e.target.closest("[data-dialog]"); if (o) { var d = doc.querySelector(o.getAttribute("data-dialog")); if (d && !d.open) d.showModal(); return; }
    var c = e.target.closest("[data-close]"); if (c && c.closest("dialog")) { c.closest("dialog").close(c.value || ""); return; }
    if (e.target.tagName === "DIALOG" && e.target.open) {
      var r = e.target.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) e.target.close("");
    }
  });

  /* ---------- confirm in place ---------- */
  function resetConfirm(box) { box.removeAttribute("data-asking"); var s = box.querySelector(".swap"); if (s) s.removeAttribute("data-on"); var x = box.querySelector(".confirm-extra"); if (x) x.inert = true; }
  doc.addEventListener("click", function (e) {
    var trigger = e.target.closest("[data-confirm]"), cancel = e.target.closest("[data-cancel]");
    if (cancel && cancel.closest(".confirm")) { var b0 = cancel.closest(".confirm"); resetConfirm(b0); b0.querySelector("[data-confirm]").focus({ preventScroll: true }); return; }
    if (!trigger) return;
    var box = trigger.closest(".confirm"); if (!box) return;
    if (box.hasAttribute("data-asking")) { resetConfirm(box); emit(box, "confirm"); return; }
    box.setAttribute("data-asking", ""); var s = box.querySelector(".swap"); if (s) s.setAttribute("data-on", ""); var x = box.querySelector(".confirm-extra"); if (x) x.inert = false;
  });
  doc.addEventListener("keydown", function (e) { if (e.key === "Escape") all(".confirm[data-asking]").forEach(resetConfirm); });
  doc.addEventListener("pointerdown", function (e) { all(".confirm[data-asking]").forEach(function (b) { if (!b.contains(e.target)) resetConfirm(b); }); });

  /* ---------- copy ---------- */
  doc.addEventListener("click", function (e) {
    var b = e.target.closest("[data-copy]"); if (!b) return;
    var src = b.getAttribute("data-copy"), node = src ? doc.querySelector(src) : null, text = node ? node.textContent : b.getAttribute("data-text") || "";
    try { if (navigator.clipboard) navigator.clipboard.writeText(text).catch(function () {}); } catch (err) {}
    var s = b.querySelector(".swap"); if (!s) return;
    s.setAttribute("data-on", ""); clearTimeout(b._copyTimer); b._copyTimer = later(function () { s.removeAttribute("data-on"); }, 1400);
  });

  /* ---------- toasts ---------- */
  Keys.toast = function (text, opts) {
    opts = opts || {};
    var box = doc.querySelector(".toasts");
    if (!box) { box = doc.createElement("div"); box.className = "toasts"; box.setAttribute("aria-live", "polite"); doc.body.appendChild(box); }
    var slot = doc.createElement("div"); slot.className = "toast-slot";
    var t = doc.createElement("div"); t.className = "toast"; t.setAttribute("role", "status");
    var span = doc.createElement("span"); span.textContent = text; t.appendChild(span);
    var bar = doc.createElement("i"); bar.className = "toast-bar"; bar.style.animationDuration = (opts.duration || 4000) + "ms"; t.appendChild(bar);
    slot.appendChild(t); box.appendChild(slot);
    var h = slot.offsetHeight;
    if (!reduce.matches) slot.animate([{ height: "0px" }, { height: h + "px" }], { duration: 300, easing: EASE });
    var gone = false;
    function dismiss() {
      if (gone) return; gone = true;
      t.setAttribute("data-leaving", ""); slot.setAttribute("data-leaving", "");
      var a = slot.animate([{ height: slot.offsetHeight + "px" }, { height: "0px" }], { duration: reduce.matches ? 150 : 260, easing: EASE, fill: "forwards" });
      a.onfinish = function () { slot.remove(); };
    }
    bar.addEventListener("animationend", dismiss); t.addEventListener("click", dismiss);
    return dismiss;
  };

  /* ---------- rolling values and steppers ---------- */
  function rollCell(ch) { var c = doc.createElement("span"); c.className = "roll-c"; var s = doc.createElement("span"); s.textContent = ch; c.appendChild(s); return c; }
  Keys.roll = function (el, text, dir) {
    text = String(text);
    var prev = el.getAttribute("data-text"), d = dir < 0 ? -1 : 1;
    if (prev === null) { /* first paint: build the slots, no motion */
      el.setAttribute("data-text", text); el.setAttribute("aria-label", text); el.textContent = "";
      text.split("").forEach(function (ch) { el.appendChild(rollCell(ch)); });
      return;
    }
    if (prev === text) return;
    el.setAttribute("data-text", text); el.setAttribute("aria-label", text);
    var cells = all(":scope > .roll-c", el), chars = text.split("");
    cells.slice(chars.length).forEach(function (c) { c.remove(); });
    chars.forEach(function (ch, i) {
      var cell = cells[i];
      if (!cell) { cell = rollCell(ch); el.appendChild(cell); motion(cell.firstChild, [{ opacity: 0, transform: "translateY(" + d * 100 + "%)" }, { opacity: 1, transform: "translateY(0)" }], 220); return; }
      all(":scope > .roll-out", cell).forEach(function (n) { n.remove(); });
      var live = cell.firstElementChild; if (live && live.textContent === ch) return;
      var next = doc.createElement("span"); next.textContent = ch; cell.appendChild(next);
      motion(next, [{ opacity: 0, transform: "translateY(" + d * 100 + "%)" }, { opacity: 1, transform: "translateY(0)" }], 220);
      if (!live) return;
      live.className = "roll-out"; live.setAttribute("aria-hidden", "true");
      var out = motion(live, [{ opacity: 1, transform: "translateY(0)" }, { opacity: 0, transform: "translateY(" + -d * 100 + "%)" }], 220, "forwards");
      out.onfinish = function () { live.remove(); };
    });
  };
  doc.addEventListener("click", function (e) {
    var b = e.target.closest("[data-step]"); if (!b) return;
    var box = b.closest(".stepper"), out = box.querySelector("output"), step = Number(b.getAttribute("data-step"));
    var min = box.dataset.min === undefined ? -Infinity : Number(box.dataset.min), max = box.dataset.max === undefined ? Infinity : Number(box.dataset.max);
    var v = Number(box.dataset.value || 0), n = Math.max(min, Math.min(max, v + step));
    if (n === v) return;
    box.dataset.value = n; Keys.roll(out, n, step); emit(box, "change", { value: n });
    all("[data-step]", box).forEach(function (x) { var s = Number(x.getAttribute("data-step")); x.disabled = (s < 0 && n <= min) || (s > 0 && n >= max); });
  });

  /* ---------- sliders ---------- */
  function paintSlider(s) {
    var min = Number(s.min || 0), max = Number(s.max || 100);
    s.style.setProperty("--p", ((Number(s.value) - min) / (max - min)) * 100 + "%");
    var out = s.id && doc.querySelector('output[for="' + s.id + '"]'); if (out) out.textContent = s.value + (out.dataset.unit ? " " + out.dataset.unit : "");
  }
  doc.addEventListener("input", function (e) { if (e.target.classList && e.target.classList.contains("slider")) paintSlider(e.target); });

  /* ---------- disclosure ---------- */
  doc.addEventListener("click", function (e) {
    var b = e.target.closest(".disclosure-btn"); if (!b) return;
    var open = b.getAttribute("aria-expanded") !== "true"; b.setAttribute("aria-expanded", open ? "true" : "false");
    var body = b.nextElementSibling; if (body) body.inert = !open;
  });

  /* ---------- lists: removed rows fade and the rest slide into the gap ---------- */
  Keys.removeRow = function (li) {
    if (li._leaving) return; li._leaving = true; li.style.pointerEvents = "none"; li.style.overflow = "hidden";
    motion(li, [{ opacity: 1, filter: "blur(0px)" }, { opacity: 0, filter: "blur(3px)" }], 240, "forwards");
    var a = li.animate([{ height: li.offsetHeight + "px" }, { height: "0px" }], { duration: reduce.matches ? 0 : 260, easing: EASE, fill: "forwards" });
    a.onfinish = function () { li.remove(); };
  };
  Keys.addRow = function (list, li) {
    list.appendChild(li); var h = li.offsetHeight; li.style.overflow = "hidden";
    if (!reduce.matches) li.animate([{ height: "0px" }, { height: h + "px" }], { duration: 260, easing: EASE });
    var a = motion(li, [{ opacity: 0, filter: "blur(3px)" }, { opacity: 1, filter: "blur(0px)" }], 220, "backwards", 90);
    a.onfinish = function () { li.style.overflow = ""; };
  };
  doc.addEventListener("click", function (e) { var b = e.target.closest("[data-remove]"); if (b && b.closest("li")) Keys.removeRow(b.closest("li")); });

  /* ---------- bars ---------- */
  Keys.bars = function (el, values) {
    var max = Math.max.apply(null, values), bars = all("i", el);
    values.forEach(function (v, i) { var b = bars[i]; if (!b) return; b.style.setProperty("--v", (v / max).toFixed(3)); b.style.setProperty("--i", i); if (v === max) b.setAttribute("data-peak", ""); else b.removeAttribute("data-peak"); });
  };

  /* ---------- light and dark ---------- */
  /* light and dark switch in one frame: a crossfade between inverted pages turns to grey mush halfway */
  function paintModeLabels() { all("[data-mode-toggle] [data-mode-label]").forEach(function (r) { r.textContent = root.dataset.mode === "dark" ? "Light" : "Dark"; }); }
  Keys.setMode = function (mode) {
    root.setAttribute("data-switching", ""); /* no control may lag behind the page */
    root.dataset.mode = mode; void root.offsetWidth;
    requestAnimationFrame(function () { requestAnimationFrame(function () { root.removeAttribute("data-switching"); }); });
    try { localStorage.setItem("keys-mode", mode); } catch (err) {}
    paintModeLabels();
  };
  doc.addEventListener("click", function (e) { if (e.target.closest("[data-mode-toggle]")) Keys.setMode(root.dataset.mode === "dark" ? "light" : "dark"); });

  Keys.init = function (el) {
    all(".seg, .tiles", el).forEach(initGroup);
    all(".tabs", el).forEach(initTabs);
    all(".slider", el).forEach(paintSlider);
    all(".confirm-extra", el).forEach(function (x) { x.inert = !x.closest(".confirm").hasAttribute("data-asking"); });
    all(".disclosure-btn", el).forEach(function (b) { var body = b.nextElementSibling; if (body) body.inert = b.getAttribute("aria-expanded") !== "true"; });
    paintModeLabels();
    all(".stepper", el).forEach(function (box) { var out = box.querySelector("output"); if (out && out.getAttribute("data-text") === null) { var v = box.dataset.value || out.textContent.trim() || "0"; box.dataset.value = v; out.textContent = v; } });
    all(".roll", el).forEach(function (r) { if (r.getAttribute("data-text") === null) Keys.roll(r, r.textContent.trim(), 1); });
  };
  if (doc.readyState === "loading") doc.addEventListener("DOMContentLoaded", function () { Keys.init(doc); }); else Keys.init(doc);
  if (doc.fonts && doc.fonts.ready) doc.fonts.ready.then(function () { window.dispatchEvent(new Event("resize")); all(".seg").forEach(function (g) { var t = g.querySelector(".seg-thumb"); if (t) place(t, g.querySelector('[aria-checked="true"]'), false); }); });
})();
