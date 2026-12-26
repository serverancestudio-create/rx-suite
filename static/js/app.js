(function () {
  "use strict";

  var $ = function (s, root) { return (root || document).querySelector(s); };
  var $$ = function (s, root) { return Array.prototype.slice.call((root || document).querySelectorAll(s)); };
  var on = function (el, ev, fn) { if (el) el.addEventListener(ev, fn); };

  var state = {
    fieldRects: [],
    fields: {},
    activeField: null,
    printSettings: { paper_width_mm: 0, paper_height_mm: 0, margin_mm: 0 },
    editor: { fieldRects: [], drawing: null, pendingRect: null, selectedIdx: -1, interact: null },
    drugs: [],
    diseases: [],
    presetDrugsDraft: [],
    // Stage zoom: baseScale fits container, zoom is user factor
    imgNatural: { w: 0, h: 0 },
    baseScale: 1,
    zoom: 1,
    minZoom: 0.5,
    maxZoom: 4,
    scale: 1,
    activePointers: {},
    pinchStartDist: 0,
    pinchStartZoom: 1,
    charMode: null, // null | "digits" | "letters" — recognition character-class lock
  };

  /** Sorts field names like "drug_1", "drug_2", … "drug_10" in NUMERIC
   * order. A plain Array.sort() compares these as strings, which puts
   * "drug_10" and "drug_11" right after "drug_1" (before "drug_2") — so
   * once a template has 10+ drug rows, applying a preset or a suggestion
   * silently lands in the wrong slot. Fields without a trailing "_<n>"
   * fall back to 0 so they don't crash the comparator. */
  function sortDrugFieldNames(names) {
    return names.slice().sort(function (a, b) {
      var na = /_(\d+)$/.exec(a), nb = /_(\d+)$/.exec(b);
      return (na ? parseInt(na[1], 10) : 0) - (nb ? parseInt(nb[1], 10) : 0);
    });
  }

  function api(url, opts) {
    opts = opts || {};
    var headers = Object.assign({}, opts.headers || {});
    if (!(opts.body instanceof FormData)) {
      headers["Content-Type"] = headers["Content-Type"] || "application/json";
    }
    opts.headers = headers;
    return fetch(url, opts).then(function (r) {
      var ct = r.headers.get("content-type") || "";
      if (ct.indexOf("application/json") >= 0) {
        return r.json().then(function (j) {
          if (!r.ok) throw new Error(j.error || ("HTTP " + r.status));
          return j;
        });
      }
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r;
    });
  }

  function toast(msg, cls) {
    var t = $("#toast");
    if (!t) return;
    t.textContent = msg;
    t.className = "toast" + (cls ? " " + cls : "");
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { t.className = "toast hidden"; }, 2800);
  }

  function openModal(id) {
    var m = $("#" + id);
    if (m) m.classList.remove("hidden");
  }
  function closeModal(id) {
    var m = $("#" + id);
    if (m) m.classList.add("hidden");
  }

  // ─── Tabs ───
  function bindTabs() {
    $$(".main-tabs .tab").forEach(function (btn) {
      on(btn, "click", function () {
        // Leaving the Rx tab (or just navigating around) with the write bar
        // still open used to leave it floating over the next screen with
        // stale content, and whatever the doctor had typed but not
        // confirmed was silently dropped. Commit it instead — matches the
        // "confirm on Enter" behavior the bar already has, just triggered
        // by navigation too.
        if (state.activeField) commitField();
        $$(".main-tabs .tab").forEach(function (b) { b.classList.toggle("active", b === btn); });
        var view = btn.getAttribute("data-view");
        $$(".view").forEach(function (v) { v.classList.remove("active"); });
        var el = $("#view-" + view);
        if (el) el.classList.add("active");
        if (view === "rx") loadConfig();
        if (view === "editor") loadEditor();
        if (view === "pharmacy") loadDrugs();
        if (view === "diseases") { loadDrugsForPicker(); loadDiseases(); }
        if (view === "history") loadHistory();
      });
    });
  }

  // ─── RX: config + fields ───
  function loadConfig() {
    api("/api/config").then(function (cfg) {
      state.fieldRects = cfg.field_rects || [];
      state.printSettings = cfg.print_settings || { paper_width_mm: 0, paper_height_mm: 0, margin_mm: 0 };
      var img = $("#templateImg");
      var noTpl = $("#noTemplate");
      if (cfg.template_available && cfg.template_url) {
        // Force reload even if same URL (cache-bust)
        img.onload = function () {
          if (noTpl) noTpl.classList.add("hidden");
          state.imgNatural = { w: img.naturalWidth, h: img.naturalHeight };
          fitStage();
        };
        img.onerror = function () {
          if (noTpl) noTpl.classList.remove("hidden");
          toast("Failed to load template image", "error");
        };
        img.src = cfg.template_url + "?t=" + Date.now();
      } else {
        if (noTpl) noTpl.classList.remove("hidden");
        img.removeAttribute("src");
        var layer = $("#fieldsLayer");
        if (layer) layer.innerHTML = "";
      }
      loadPresetsPanel();
      filterSuggestions("");
    }).catch(function (e) {
      toast("Load error: " + e.message, "error");
    });
  }

  function renderFields() {
    var layer = $("#fieldsLayer");
    var img = $("#templateImg");
    if (!layer || !img || !img.naturalWidth) return;
    layer.innerHTML = "";
    var scale = state.scale || (img.clientWidth / Math.max(1, img.naturalWidth));
    state.fieldRects.forEach(function (fr) {
      var box = document.createElement("div");
      box.className = "field-box";
      if (state.activeField === fr.field) box.classList.add("active");
      box.style.left = (fr.rect[0] * scale) + "px";
      box.style.top = (fr.rect[1] * scale) + "px";
      box.style.width = (fr.rect[2] * scale) + "px";
      box.style.height = (fr.rect[3] * scale) + "px";
      var pt = fieldFontPt(fr, fr.rect[3]);
      var val = document.createElement("span");
      val.className = "field-value";
      val.setAttribute("dir", "ltr");
      val.style.direction = "ltr";
      val.style.textAlign = "left";
      val.style.fontSize = Math.max(8, Math.round(pt * scale)) + "px";
      var ff = fr.font_family || "Segoe UI";
      val.style.fontFamily = '"' + ff + '", "Segoe UI", Arial, Helvetica, Tahoma, sans-serif';
      val.textContent = state.fields[fr.field] || "";
      box.appendChild(val);
      on(box, "click", function (e) {
        e.stopPropagation();
        openFieldEditor(fr.field);
      });
      layer.appendChild(box);
    });
  }
  on(window, "resize", function () {
    // RX stage zoom/fit is debounced inside bindZoomAndFont
    if ($("#view-editor") && $("#view-editor").classList.contains("active")) renderEditorFields();
  });

  function openFieldEditor(field) {
    state.activeField = field;
    if ($("#writeFieldTag")) $("#writeFieldTag").textContent = field;
    setRecognizeStatus(
      "Field «" + field + "» — write; second stroke of same letter (e.g. A) here; next letter slightly aside",
      ""
    );
    updateInkCapture();
    resizeInkCanvas();
    var input = $("#writeInput");
    if (input) {
      input.setAttribute("dir", "ltr");
      input.style.direction = "ltr";
      input.style.textAlign = "left";
      input.value = state.fields[field] || "";
      input.focus();
      // caret at end for continuous English typing
      try {
        var len = input.value.length;
        input.setSelectionRange(len, len);
      } catch (e) {}
    }
    renderFields();
    updateFontLabel();
  }

  function commitField() {
    if (!state.activeField) return;
    state.fields[state.activeField] = ($("#writeInput").value || "").trim();
    clearInk(true);
    updateInkCapture();
    renderFields();
    setRecognizeStatus("Saved in field «" + state.activeField + "»", "ready");
  }

  function cancelField() {
    clearInk(true);
    state.activeField = null;
    updateInkCapture();
    if ($("#writeFieldTag")) $("#writeFieldTag").textContent = "No field selected";
    setRecognizeStatus("Tap a field and write", "");
    renderFields();
  }

  // Keeps the sidebar suggestion search narrowed to whatever is currently
  // in the write field — whether typed on a keyboard or recognized live
  // from handwriting — so the suggestion list always reflects what's been
  // entered so far without the user having to also type it into search.
  var writeSuggestSyncTimer = null;
  function syncSuggestFromWriteInput(val) {
    var searchBox = $("#suggestSearch");
    if (searchBox) searchBox.value = val || "";
    clearTimeout(writeSuggestSyncTimer);
    writeSuggestSyncTimer = setTimeout(function () {
      filterSuggestions(val || "");
    }, 200);
  }

  /** Sets #writeInput's value AND narrows the suggestion search to match —
   * use this (instead of assigning $("#writeInput").value directly)
   * anywhere the recognized/committed text is pushed into the write field
   * programmatically, so handwritten input filters suggestions the same
   * way typed input does. */
  function setWriteInputValue(text) {
    var el = $("#writeInput");
    if (el) el.value = text || "";
    syncSuggestFromWriteInput(text || "");
  }

  /** Deletes the last character of the active field — the eraser's
   * tap-to-delete action, also reachable from the Backspace key so the
   * user doesn't have to aim the pointer at the character to erase it. */
  function deleteLastCharacter() {
    if (!state.activeField) return;
    var curTxt = state.fields[state.activeField] || "";
    if (!curTxt.length) return;
    state.fields[state.activeField] = curTxt.slice(0, -1);
    setWriteInputValue(state.fields[state.activeField]);
    renderFields();
    setRecognizeStatus("Deleted last character", "ready");
  }

  // ─── Suggestions + presets panel ───
  function bindSidePanel() {
    $$(".ptab").forEach(function (btn) {
      on(btn, "click", function () {
        $$(".ptab").forEach(function (b) { b.classList.toggle("active", b === btn); });
        var p = btn.getAttribute("data-panel");
        $("#panel-suggest").classList.toggle("hidden", p !== "suggest");
        $("#panel-preset").classList.toggle("hidden", p !== "preset");
        if (p === "preset") loadPresetsPanel();
      });
    });
    // Debounced like the history search below — this hits the DB on every
    // keystroke otherwise, which is wasted work while someone is still
    // mid-word.
    var suggestTimer = null;
    on($("#suggestSearch"), "input", function (e) {
      var val = e.target.value;
      clearTimeout(suggestTimer);
      suggestTimer = setTimeout(function () { filterSuggestions(val); }, 200);
    });
  }

  function filterSuggestions(q) {
    api("/api/suggestions?q=" + encodeURIComponent(q || "") + "&kind=all&limit=40")
      .then(function (data) {
        var list = $("#suggestList");
        if (!list) return;
        list.innerHTML = "";
        (data.suggestions || []).forEach(function (s) {
          var li = document.createElement("li");
          li.innerHTML = "<div class='s-label'></div><div class='s-meta'></div>";
          li.querySelector(".s-label").textContent = s.label;
          li.querySelector(".s-meta").textContent = (s.meta || s.kind || "");
          on(li, "click", function () { applySuggestion(s); });
          list.appendChild(li);
        });
      })
      .catch(function () {});
  }

  function applySuggestion(s) {
    if (s.kind === "diagnosis" && s.drugs && s.drugs.length) {
      applyPreset(s.label, s.drugs);
      return;
    }
    if (s.kind === "patient") {
      state.fields.patient_name = s.value;
      renderFields();
      toast("Patient name applied", "success");
      return;
    }
    // drug or generic
    var text = s.full_text || s.value || s.label;
    if (state.activeField) {
      $("#writeInput").value = text;
      commitField();
      return;
    }
    // fill next empty drug_* slot
    var drugFields = sortDrugFieldNames(state.fieldRects
      .map(function (f) { return f.field; })
      .filter(function (n) { return /^drug_\d+$/.test(n); }));
    var target = null;
    for (var i = 0; i < drugFields.length; i++) {
      if (!state.fields[drugFields[i]]) { target = drugFields[i]; break; }
    }
    if (!target && drugFields.length) target = drugFields[drugFields.length - 1];
    if (target) {
      state.fields[target] = text;
      renderFields();
      toast("Drug placed in «" + target + "»", "success");
    } else if (state.fieldRects.length) {
      // no drug slots — put in active or first field
      var first = state.fieldRects[0].field;
      state.fields[first] = text;
      renderFields();
    } else {
      toast("Define template fields first", "error");
    }
  }

  function applyPreset(name, drugs) {
    state.fields.diagnosis = name;
    var drugFields = sortDrugFieldNames(state.fieldRects
      .map(function (f) { return f.field; })
      .filter(function (n) { return /^drug_\d+$/.test(n); }));
    // clear existing drug fields first
    drugFields.forEach(function (f) { delete state.fields[f]; });
    drugs.forEach(function (line, idx) {
      if (idx < drugFields.length) {
        state.fields[drugFields[idx]] = typeof line === "string" ? line : (line.full_text || line.name || "");
      }
    });
    if (!state.fields.date) {
      state.fields.date = new Date().toISOString().slice(0, 10);
    }
    renderFields();
    toast("Preset «" + name + "» applied", "success");
  }

  function loadPresetsPanel() {
    api("/api/diseases").then(function (data) {
      var list = $("#presetList");
      if (!list) return;
      list.innerHTML = "";
      (data.diseases || []).forEach(function (d) {
        var li = document.createElement("li");
        li.innerHTML = "<div class='s-label'></div><div class='s-meta'></div>";
        li.querySelector(".s-label").textContent = d.name;
        li.querySelector(".s-meta").textContent = (d.drugs || []).length + " drugs";
        on(li, "click", function () { applyPreset(d.name, d.drugs || []); });
        list.appendChild(li);
      });
    }).catch(function () {});
  }

  // ─── Save / Print / Clear / Preview ───
  function clearAllRxFields() {
    if (!confirm("Clear all Rx fields?")) return;
    state.fields = {};
    renderFields();
    toast("Cleared");
  }

  /** Keyboard shortcuts that should work from anywhere on the Rx page, not
   * just while a specific input has focus:
   *   - Backspace: erase the active field's last character (same action as
   *     the eraser's tap-to-delete) when focus isn't in a text field —
   *     e.g. while the pointer/pen is being used on the canvas.
   *   - Ctrl+X: "Clear all" (same as the 🗑 Clear all button). Only fires
   *     outside editable elements so it never hijacks the browser's normal
   *     Cut-selected-text shortcut while typing.
   */
  function bindGlobalShortcuts() {
    on(document, "keydown", function (e) {
      var t = e.target;
      var tag = (t && t.tagName) || "";
      var editable = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" ||
        (t && t.isContentEditable);

      if (e.key === "Backspace" && !editable) {
        if (!state.activeField) return;
        e.preventDefault();
        deleteLastCharacter();
        return;
      }

      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey &&
          (e.key === "x" || e.key === "X") && !editable) {
        e.preventDefault();
        clearAllRxFields();
      }
    });
  }

  function bindRxActions() {
    on($("#writeDone"), "click", commitField);
    on($("#writeCancel"), "click", cancelField);
    on($("#writeInput"), "keydown", function (e) {
      if (e.key === "Enter") commitField();
      if (e.key === "Escape") cancelField();
      if (e.key === "Backspace") {
        // Cursor at the end (the normal case: handwriting always appends
        // there, and selectField() puts the caret there too) → treat like
        // the eraser's delete-last-character, which keeps state.fields in
        // sync. Mid-text edits (cursor not at the end) still use the
        // browser's normal backspace so manual typos can be fixed anywhere.
        var atEnd = e.target.selectionStart === e.target.value.length &&
                    e.target.selectionEnd === e.target.value.length;
        if (atEnd) {
          e.preventDefault();
          deleteLastCharacter();
        }
      }
    });
    on($("#writeInput"), "input", function (e) {
      syncSuggestFromWriteInput(e.target.value);
    });

    on($("#btnClearRx"), "click", clearAllRxFields);

    on($("#btnSave"), "click", function () {
      if (!state.fields.date) state.fields.date = new Date().toISOString().slice(0, 10);
      api("/api/save_prescription", {
        method: "POST",
        body: JSON.stringify({ fields: state.fields }),
      }).then(function (res) {
        if (res.ok) toast("Saved" + (res.filename ? ": " + res.filename : ""), "success");
        else toast(res.error || "Error", "error");
      }).catch(function (e) { toast("Save failed: " + e.message, "error"); });
    });

    function applyPrintSizeOverride() {
      var ps = state.printSettings || {};
      var w = Number(ps.paper_width_mm) || 0;
      var h = Number(ps.paper_height_mm) || 0;
      var m = Number(ps.margin_mm) || 0;
      var style = $("#printSizeOverride");
      if (!style) {
        style = document.createElement("style");
        style.id = "printSizeOverride";
        document.head.appendChild(style);
      }
      if (w > 0 && h > 0) {
        // Exact physical size, calibrated in the Template Editor. object-fit
        // stays "contain" (not "fill") so a small mismatch between the
        // entered mm and the template photo's own pixel aspect ratio never
        // distorts/stretches the ink — it would just letterbox instead,
        // which is far safer for a medical document.
        style.textContent =
          "@media print { @page { size: " + w + "mm " + h + "mm; margin: " + m + "mm; } " +
          "#previewImg { width: " + w + "mm !important; height: " + h + "mm !important; } }";
      } else {
        style.textContent = "";
      }
    }

    function doPreview(thenPrint) {
      fetch("/api/render_preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fields: state.fields }),
      }).then(function (r) {
        if (!r.ok) return r.json().then(function (j) { throw new Error(j.error || "Error"); });
        return r.blob();
      }).then(function (blob) {
        var url = URL.createObjectURL(blob);
        var img = $("#previewImg");
        img.src = url;
        openModal("previewModal");
        if (thenPrint) {
          img.onload = function () {
            applyPrintSizeOverride();
            var ps = state.printSettings || {};
            if (!(Number(ps.paper_width_mm) > 0)) {
              toast("اندازهٔ کاغذ کالیبره نشده — چاپ با A4 تنظیم می‌شود", "error");
            }
            setTimeout(function () { window.print(); }, 200);
          };
        }
      }).catch(function (e) { toast("Preview: " + e.message, "error"); });
    }

    on($("#btnPreview"), "click", function () { doPreview(false); });
    on($("#btnPrint"), "click", function () { doPreview(true); });
    on($("#btnPrintFromPreview"), "click", function () { applyPrintSizeOverride(); window.print(); });
  }

  // ─── Pharmacy ───
  function loadDrugs() {
    api("/api/drugs").then(function (data) {
      state.drugs = data.drugs || [];
      renderDrugsTable($("#drugSearch") ? $("#drugSearch").value : "");
      loadDrugsForPicker();
    }).catch(function (e) { toast(e.message, "error"); });
  }

  function renderDrugsTable(filter) {
    var tbody = $("#drugsTable tbody");
    if (!tbody) return;
    tbody.innerHTML = "";
    var q = (filter || "").toLowerCase();
    state.drugs.forEach(function (d) {
      if (q && (d.name || "").toLowerCase().indexOf(q) < 0) return;
      var tr = document.createElement("tr");
      tr.innerHTML =
        "<td></td><td></td><td></td><td></td><td></td>" +
        "<td class='row-actions'>" +
        "<button type='button' class='edit' title='Edit'>✏️</button>" +
        "<button type='button' class='del' title='Delete'>🗑</button></td>";
      var cells = tr.querySelectorAll("td");
      cells[0].textContent = d.name;
      cells[1].textContent = d.type || "";
      cells[2].textContent = d.dosage || "";
      cells[3].textContent = (d.times_left || 1) + "×" + (d.times_right || 3);
      cells[4].textContent = d.time_of_day || "";
      on(cells[5].querySelector(".edit"), "click", function () { fillDrugForm(d); });
      on(cells[5].querySelector(".del"), "click", function () {
        if (!confirm("Delete «" + d.name + "»?")) return;
        api("/api/drugs/" + d.id, { method: "DELETE" })
          .then(function () { toast("Deleted", "success"); loadDrugs(); })
          .catch(function (e) { toast(e.message, "error"); });
      });
      tbody.appendChild(tr);
    });
  }

  function fillDrugForm(d) {
    $("#drugId").value = d.id;
    $("#drugName").value = d.name || "";
    $("#drugType").value = d.type || "Tab";
    $("#drugDosage").value = d.dosage || "";
    $("#drugTimesLeft").value = d.times_left || 1;
    $("#drugTimesRight").value = d.times_right || 3;
    $("#drugTimeOfDay").value = d.time_of_day || "Morning";
    $("#drugMeal").value = d.meal || "";
    $("#drugN").value = d.N || 1;
    $("#drugDetails").value = d.details || "";
  }

  function resetDrugForm() {
    $("#drugForm").reset();
    $("#drugId").value = "";
    $("#drugTimesLeft").value = 1;
    $("#drugTimesRight").value = 3;
    $("#drugN").value = 1;
  }

  function bindPharmacy() {
    on($("#drugSearch"), "input", function (e) { renderDrugsTable(e.target.value); });
    on($("#btnResetDrug"), "click", resetDrugForm);
    on($("#drugForm"), "submit", function (e) {
      e.preventDefault();
      var id = ($("#drugId").value || "").trim();
      var payload = {
        name: $("#drugName").value.trim(),
        type: $("#drugType").value,
        dosage: $("#drugDosage").value.trim(),
        times_left: parseInt($("#drugTimesLeft").value, 10) || 1,
        times_right: parseInt($("#drugTimesRight").value, 10) || 3,
        time_of_day: $("#drugTimeOfDay").value,
        meal: $("#drugMeal").value,
        N: parseInt($("#drugN").value, 10) || 1,
        details: $("#drugDetails").value.trim(),
      };
      if (!payload.name) { toast("Drug name required", "error"); return; }
      var req = id
        ? api("/api/drugs/" + id, { method: "PUT", body: JSON.stringify(payload) })
        : api("/api/drugs", { method: "POST", body: JSON.stringify(payload) });
      req.then(function () {
        toast("Drug saved", "success");
        resetDrugForm();
        loadDrugs();
      }).catch(function (err) { toast(err.message, "error"); });
    });
  }

  // ─── Disease presets ───
  function loadDrugsForPicker() {
    api("/api/drugs").then(function (data) {
      state.drugs = data.drugs || [];
      var sel = $("#diseaseDrugPick");
      if (!sel) return;
      var current = sel.value;
      sel.innerHTML = "<option value=''>— Add from pharmacy —</option>";
      state.drugs.forEach(function (d) {
        var opt = document.createElement("option");
        opt.value = d.id;
        opt.textContent = d.full_text || d.name;
        opt.setAttribute("data-full", d.full_text || d.name);
        sel.appendChild(opt);
      });
      if (current) sel.value = current;
    }).catch(function () {});
  }

  function renderPresetDrugsDraft() {
    var ul = $("#presetDrugsList");
    if (!ul) return;
    ul.innerHTML = "";
    state.presetDrugsDraft.forEach(function (line, idx) {
      var li = document.createElement("li");
      var span = document.createElement("span");
      span.textContent = line;
      span.title = "Double-click to edit";
      on(span, "dblclick", function () {
        var neu = prompt("Edit drug line:", line);
        if (neu !== null) {
          state.presetDrugsDraft[idx] = neu.trim();
          renderPresetDrugsDraft();
        }
      });
      var del = document.createElement("button");
      del.type = "button";
      del.textContent = "×";
      on(del, "click", function () {
        state.presetDrugsDraft.splice(idx, 1);
        renderPresetDrugsDraft();
      });
      li.appendChild(span);
      li.appendChild(del);
      ul.appendChild(li);
    });
  }

  function loadDiseases() {
    api("/api/diseases").then(function (data) {
      state.diseases = data.diseases || [];
      renderDiseasesTable($("#diseaseSearch") ? $("#diseaseSearch").value : "");
    }).catch(function (e) { toast(e.message, "error"); });
  }

  function renderDiseasesTable(filter) {
    var tbody = $("#diseasesTable tbody");
    if (!tbody) return;
    tbody.innerHTML = "";
    var q = (filter || "").toLowerCase();
    state.diseases.forEach(function (d) {
      if (q && (d.name || "").toLowerCase().indexOf(q) < 0) return;
      var tr = document.createElement("tr");
      tr.innerHTML =
        "<td></td><td></td>" +
        "<td class='row-actions'>" +
        "<button type='button' class='edit'>✏️</button>" +
        "<button type='button' class='del'>🗑</button></td>";
      tr.querySelectorAll("td")[0].textContent = d.name;
      tr.querySelectorAll("td")[1].textContent = (d.drugs || []).length;
      on(tr.querySelector(".edit"), "click", function () {
        $("#diseaseId").value = d.id;
        $("#diseaseName").value = d.name;
        state.presetDrugsDraft = (d.drugs || []).slice();
        renderPresetDrugsDraft();
      });
      on(tr.querySelector(".del"), "click", function () {
        if (!confirm("Delete preset «" + d.name + "»?")) return;
        api("/api/diseases/" + d.id, { method: "DELETE" })
          .then(function () { toast("Deleted", "success"); loadDiseases(); })
          .catch(function (e) { toast(e.message, "error"); });
      });
      tbody.appendChild(tr);
    });
  }

  function resetDiseaseForm() {
    $("#diseaseForm").reset();
    $("#diseaseId").value = "";
    state.presetDrugsDraft = [];
    renderPresetDrugsDraft();
  }

  function bindDiseases() {
    on($("#diseaseSearch"), "input", function (e) { renderDiseasesTable(e.target.value); });
    on($("#btnResetDisease"), "click", resetDiseaseForm);
    on($("#btnAddDrugToPreset"), "click", function () {
      var sel = $("#diseaseDrugPick");
      if (!sel || !sel.value) return;
      var opt = sel.options[sel.selectedIndex];
      var text = opt.getAttribute("data-full") || opt.textContent;
      if (text) {
        state.presetDrugsDraft.push(text);
        renderPresetDrugsDraft();
      }
      sel.value = "";
    });
    on($("#diseaseForm"), "submit", function (e) {
      e.preventDefault();
      var id = ($("#diseaseId").value || "").trim();
      var name = $("#diseaseName").value.trim();
      if (!name) { toast("Disease name required", "error"); return; }
      var payload = { name: name, drugs: state.presetDrugsDraft.slice() };
      var req = id
        ? api("/api/diseases/" + id, { method: "PUT", body: JSON.stringify(payload) })
        : api("/api/diseases", { method: "POST", body: JSON.stringify(payload) });
      req.then(function () {
        toast("Preset saved", "success");
        resetDiseaseForm();
        loadDiseases();
      }).catch(function (err) { toast(err.message, "error"); });
    });
  }

  // ─── History ───
  function loadHistory() {
    var q = $("#historySearch") ? $("#historySearch").value : "";
    api("/api/history?q=" + encodeURIComponent(q || "") + "&limit=150")
      .then(function (data) {
        var tbody = $("#historyTable tbody");
        if (!tbody) return;
        tbody.innerHTML = "";
        (data.records || []).forEach(function (r) {
          var tr = document.createElement("tr");
          tr.innerHTML =
            "<td></td><td></td><td></td>" +
            "<td class='row-actions'>" +
            "<button type='button' class='view'>👁</button>" +
            "<button type='button' class='del'>🗑</button></td>";
          var cells = tr.querySelectorAll("td");
          cells[0].textContent = r.patient_name;
          cells[1].textContent = r.diagnosis;
          cells[2].textContent = r.date;
          on(cells[3].querySelector(".view"), "click", function () {
            if (!r.has_image) { toast("Image not available", "error"); return; }
            $("#historyModalTitle").textContent = (r.patient_name || "Rx") + " — " + (r.date || "");
            $("#historyImg").src = "/api/history/" + r.id + "/image?t=" + Date.now();
            openModal("historyModal");
          });
          on(cells[3].querySelector(".del"), "click", function () {
            if (!confirm("Delete this record?")) return;
            api("/api/history/" + r.id, { method: "DELETE" })
              .then(function () { toast("Deleted", "success"); loadHistory(); })
              .catch(function (e) { toast(e.message, "error"); });
          });
          tbody.appendChild(tr);
        });
      })
      .catch(function (e) { toast(e.message, "error"); });
  }

  function bindHistory() {
    var timer = null;
    on($("#historySearch"), "input", function () {
      clearTimeout(timer);
      timer = setTimeout(loadHistory, 250);
    });
  }

  // ─── Template Editor ───
  function loadEditor() {
    api("/api/config").then(function (cfg) {
      state.editor.fieldRects = (cfg.field_rects || []).map(function (f) {
        return {
          field: f.field,
          rect: f.rect.slice(),
          font_size: f.font_size || 16,
          font_mode: f.font_mode || "manual",
          font_family: f.font_family || "Segoe UI",
        };
      });
      state.printSettings = cfg.print_settings || { paper_width_mm: 0, paper_height_mm: 0, margin_mm: 0 };
      var wIn = $("#paperWidthMm"), hIn = $("#paperHeightMm"), mIn = $("#paperMarginMm");
      if (wIn) wIn.value = state.printSettings.paper_width_mm || "";
      if (hIn) hIn.value = state.printSettings.paper_height_mm || "";
      if (mIn) mIn.value = state.printSettings.margin_mm || "";
      var img = $("#editorTemplateImg");
      var noTpl = $("#editorNoTemplate");
      if (cfg.template_available && cfg.template_url) {
        img.onload = function () {
          if (noTpl) noTpl.classList.add("hidden");
          renderEditorFields();
        };
        img.onerror = function () {
          if (noTpl) noTpl.classList.remove("hidden");
        };
        img.src = cfg.template_url + "?t=" + Date.now();
      } else {
        if (noTpl) noTpl.classList.remove("hidden");
        img.removeAttribute("src");
      }
      renderFieldList();
    }).catch(function (e) { toast(e.message, "error"); });
    loadHandwriting();
  }

  function renderEditorFields() {
    var layer = $("#editorFieldsLayer");
    var img = $("#editorTemplateImg");
    if (!layer || !img || !img.naturalWidth) return;
    layer.innerHTML = "";
    var scale = img.clientWidth / img.naturalWidth;
    state.editor.fieldRects.forEach(function (fr, idx) {
      var box = document.createElement("div");
      box.className = "field-box" + (state.editor.selectedIdx === idx ? " selected" : "");
      box.dataset.idx = String(idx);
      box.style.left = (fr.rect[0] * scale) + "px";
      box.style.top = (fr.rect[1] * scale) + "px";
      box.style.width = (fr.rect[2] * scale) + "px";
      box.style.height = (fr.rect[3] * scale) + "px";
      var tag = document.createElement("span");
      tag.className = "field-name-tag";
      var modeLabel = (fr.font_mode === "auto") ? "auto" : (fr.font_size || 12) + "px";
      tag.textContent = fr.field + " (" + modeLabel + ")";
      box.appendChild(tag);
      var handle = document.createElement("div");
      handle.className = "resize-handle";
      handle.dataset.resize = "1";
      box.appendChild(handle);
      layer.appendChild(box);
    });
    if (state.editor.drawing) {
      var d = state.editor.drawing;
      var box = document.createElement("div");
      box.className = "field-box";
      box.style.left = (d.x * scale) + "px";
      box.style.top = (d.y * scale) + "px";
      box.style.width = (d.w * scale) + "px";
      box.style.height = (d.h * scale) + "px";
      layer.appendChild(box);
    }
  }

  function renderFieldList() {
    var root = $("#fieldList");
    if (!root) return;
    root.innerHTML = "";
    state.editor.fieldRects.forEach(function (fr, idx) {
      var row = document.createElement("div");
      row.className = "field-row" + (state.editor.selectedIdx === idx ? " selected-row" : "");
      row.dataset.idx = String(idx);
      on(row, "click", function (e) {
        if (e.target.tagName === "INPUT" || e.target.tagName === "SELECT" || e.target.tagName === "BUTTON") return;
        state.editor.selectedIdx = idx;
        renderFieldList();
        renderEditorFields();
      });
      var nameInput = document.createElement("input");
      nameInput.type = "text";
      nameInput.value = fr.field;
      nameInput.title = "Field name";
      on(nameInput, "input", function () {
        fr.field = nameInput.value.trim();
        renderEditorFields();
      });
      var modeSel = document.createElement("select");
      modeSel.className = "mode-select";
      modeSel.innerHTML = '<option value="auto">Auto</option><option value="manual">Manual</option>';
      modeSel.value = fr.font_mode === "auto" ? "auto" : "manual";
      on(modeSel, "change", function () {
        fr.font_mode = modeSel.value;
        sizeInput.disabled = fr.font_mode === "auto";
        renderEditorFields();
      });
      var sizeInput = document.createElement("input");
      sizeInput.type = "number";
      sizeInput.min = "6";
      sizeInput.max = "60";
      sizeInput.value = fr.font_size || 12;
      sizeInput.title = "Font size (manual)";
      sizeInput.disabled = fr.font_mode === "auto";
      on(sizeInput, "input", function () {
        fr.font_size = parseInt(sizeInput.value, 10) || 12;
        fr.font_mode = "manual";
        modeSel.value = "manual";
        renderEditorFields();
      });
      var del = document.createElement("button");
      del.className = "del-field";
      del.type = "button";
      del.textContent = "×";
      del.title = "Delete";
      on(del, "click", function () {
        state.editor.fieldRects.splice(idx, 1);
        if (state.editor.selectedIdx === idx) state.editor.selectedIdx = -1;
        else if (state.editor.selectedIdx > idx) state.editor.selectedIdx--;
        renderFieldList();
        renderEditorFields();
      });
      row.appendChild(nameInput);
      row.appendChild(modeSel);
      row.appendChild(sizeInput);
      row.appendChild(del);
      root.appendChild(row);
    });
  }

  function openFieldNameDialog(opts) {
    opts = opts || {};
    var preset = $("#fieldNamePreset");
    var custom = $("#fieldNameCustom");
    var autoCb = $("#fieldFontAuto");
    var sizeInp = $("#fieldFontSize");
    var sizeWrap = $("#fieldFontSizeWrap");
    if (opts.name) {
      var found = false;
      for (var i = 0; i < preset.options.length; i++) {
        if (preset.options[i].value === opts.name) {
          preset.value = opts.name;
          found = true;
          break;
        }
      }
      if (!found) {
        preset.value = "custom";
        custom.value = opts.name;
      } else {
        custom.value = "";
      }
    }
    $("#customFieldWrap").classList.toggle("hidden", preset.value !== "custom");
    var isAuto = (opts.font_mode || "auto") === "auto";
    if (autoCb) autoCb.checked = isAuto;
    if (sizeInp) sizeInp.value = opts.font_size || 12;
    if (sizeWrap) sizeWrap.classList.toggle("hidden", isAuto);
    openModal("fieldNameModal");
  }

  function bindEditor() {
    on($("#templateUpload"), "change", function (e) {
      var f = e.target.files && e.target.files[0];
      if (!f) return;
      var fd = new FormData();
      fd.append("file", f);
      fetch("/api/template/upload", { method: "POST", body: fd })
        .then(function (r) { return r.json(); })
        .then(function (res) {
          if (res.ok) {
            toast("Template loaded", "success");
            loadEditor();
          } else {
            toast(res.error || "Error", "error");
          }
        })
        .catch(function (err) { toast("Upload failed: " + err.message, "error"); });
      e.target.value = "";
    });

    var stage = $("#editorStage");
    var dragStart = null;

    function imgScale() {
      var img = $("#editorTemplateImg");
      if (!img || !img.naturalWidth) return null;
      var r = img.getBoundingClientRect();
      return { img: img, r: r, scale: img.naturalWidth / r.width };
    }

    on(stage, "pointerdown", function (e) {
      var s = imgScale();
      if (!s) return;
      if (e.target.closest && e.target.closest("button")) return;
      var r = s.r, scale = s.scale;
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) return;

      // Hit-test existing field (topmost last)
      var ix = (e.clientX - r.left) * scale;
      var iy = (e.clientY - r.top) * scale;
      var hitIdx = -1;
      var onHandle = false;
      for (var i = state.editor.fieldRects.length - 1; i >= 0; i--) {
        var fr = state.editor.fieldRects[i];
        var x = fr.rect[0], y = fr.rect[1], w = fr.rect[2], h = fr.rect[3];
        // handle zone ~12px screen
        var handlePx = 14 * scale;
        if (ix >= x + w - handlePx && ix <= x + w + 4 && iy >= y + h - handlePx && iy <= y + h + 4) {
          hitIdx = i;
          onHandle = true;
          break;
        }
        if (ix >= x && ix <= x + w && iy >= y && iy <= y + h) {
          hitIdx = i;
          break;
        }
      }

      if (hitIdx >= 0) {
        state.editor.selectedIdx = hitIdx;
        var fr = state.editor.fieldRects[hitIdx];
        state.editor.interact = {
          mode: onHandle ? "resize" : "move",
          idx: hitIdx,
          startX: ix,
          startY: iy,
          orig: fr.rect.slice(),
        };
        try { stage.setPointerCapture(e.pointerId); } catch (err) {}
        renderFieldList();
        renderEditorFields();
        e.preventDefault();
        return;
      }

      // Draw new field
      state.editor.selectedIdx = -1;
      dragStart = { x: ix, y: iy };
      try { stage.setPointerCapture(e.pointerId); } catch (err) {}
      renderFieldList();
      renderEditorFields();
    });

    on(stage, "pointermove", function (e) {
      var s = imgScale();
      if (!s) return;
      var ix = (e.clientX - s.r.left) * s.scale;
      var iy = (e.clientY - s.r.top) * s.scale;

      if (state.editor.interact) {
        var it = state.editor.interact;
        var fr = state.editor.fieldRects[it.idx];
        if (!fr) return;
        var dx = ix - it.startX;
        var dy = iy - it.startY;
        var natW = s.img.naturalWidth, natH = s.img.naturalHeight;
        if (it.mode === "move") {
          fr.rect[0] = Math.max(0, it.orig[0] + dx);
          fr.rect[1] = Math.max(0, it.orig[1] + dy);
          if (natW) fr.rect[0] = Math.min(fr.rect[0], Math.max(0, natW - fr.rect[2]));
          if (natH) fr.rect[1] = Math.min(fr.rect[1], Math.max(0, natH - fr.rect[3]));
        } else if (it.mode === "resize") {
          fr.rect[2] = Math.max(12, it.orig[2] + dx);
          fr.rect[3] = Math.max(10, it.orig[3] + dy);
          if (natW) fr.rect[2] = Math.min(fr.rect[2], natW - fr.rect[0]);
          if (natH) fr.rect[3] = Math.min(fr.rect[3], natH - fr.rect[1]);
        }
        renderEditorFields();
        return;
      }

      if (!dragStart) return;
      state.editor.drawing = {
        x: Math.min(dragStart.x, ix),
        y: Math.min(dragStart.y, iy),
        w: Math.abs(ix - dragStart.x),
        h: Math.abs(iy - dragStart.y),
      };
      renderEditorFields();
    });

    function endDrag(e) {
      if (state.editor.interact) {
        state.editor.interact = null;
        renderFieldList();
        renderEditorFields();
        return;
      }
      if (!dragStart) return;
      var d = state.editor.drawing;
      dragStart = null;
      state.editor.drawing = null;
      if (d && d.w > 10 && d.h > 8) {
        state.editor.pendingRect = d;
        state.editor.editingIdx = -1; // new field
        var nextDrug = 1;
        state.editor.fieldRects.forEach(function (f) {
          var m = /^drug_(\d+)$/.exec(f.field);
          if (m) nextDrug = Math.max(nextDrug, parseInt(m[1], 10) + 1);
        });
        var want = "drug_" + Math.min(nextDrug, 15);
        openFieldNameDialog({ name: want, font_mode: "auto", font_size: 12 });
      }
      renderEditorFields();
    }
    on(stage, "pointerup", endDrag);
    on(stage, "pointercancel", endDrag);

    on($("#fieldNamePreset"), "change", function () {
      $("#customFieldWrap").classList.toggle("hidden", $("#fieldNamePreset").value !== "custom");
    });
    on($("#fieldFontAuto"), "change", function () {
      var wrap = $("#fieldFontSizeWrap");
      if (wrap) wrap.classList.toggle("hidden", $("#fieldFontAuto").checked);
    });

    on($("#btnConfirmFieldName"), "click", function () {
      var name = $("#fieldNamePreset").value;
      if (name === "custom") name = ($("#fieldNameCustom").value || "").trim();
      if (!name) { toast("Field name required", "error"); return; }
      var isAuto = $("#fieldFontAuto") && $("#fieldFontAuto").checked;
      var size = parseInt($("#fieldFontSize").value, 10) || 12;
      var editIdx = state.editor.editingIdx;

      if (typeof editIdx === "number" && editIdx >= 0 && editIdx < state.editor.fieldRects.length) {
        // Edit existing
        var exists = state.editor.fieldRects.some(function (f, i) {
          return i !== editIdx && f.field === name;
        });
        if (exists) { toast("Duplicate field name", "error"); return; }
        var fr = state.editor.fieldRects[editIdx];
        fr.field = name;
        fr.font_mode = isAuto ? "auto" : "manual";
        fr.font_size = size;
        fr.font_family = (document.getElementById("fieldFontFamily") && document.getElementById("fieldFontFamily").value) || fr.font_family || "Segoe UI";
        state.editor.editingIdx = -1;
        closeModal("fieldNameModal");
        renderFieldList();
        renderEditorFields();
        // Apply the font settings to the Rx tab (and persist) right away —
        // no separate "Save all fields" step required for them to take
        // effect on the Rx A−/A+ control and on-canvas text.
        persistEditorFields(true);
        toast("Field updated", "success");
        return;
      }

      var d = state.editor.pendingRect;
      if (!d) { closeModal("fieldNameModal"); return; }
      var exists2 = state.editor.fieldRects.some(function (f) { return f.field === name; });
      if (exists2) {
        toast("Duplicate field name", "error");
        return;
      }
      state.editor.fieldRects.push({
        field: name,
        rect: [d.x, d.y, d.w, d.h],
        font_size: size,
        font_mode: isAuto ? "auto" : "manual",
        font_family: (document.getElementById("fieldFontFamily") && document.getElementById("fieldFontFamily").value) || "Segoe UI",
      });
      state.editor.pendingRect = null;
      state.editor.selectedIdx = state.editor.fieldRects.length - 1;
      closeModal("fieldNameModal");
      renderFieldList();
      renderEditorFields();
      persistEditorFields(true);
    });

    /** Push state.editor.fieldRects to the server and mirror the saved
     * result into state.fieldRects, so whatever font size/mode a field is
     * given here (auto height-fit or a manual pt value) is exactly what the
     * Rx tab renders and what its A−/A+ buttons adjust — the same record,
     * not a separate copy. silent=true skips the success toast, for the
     * automatic sync-on-confirm above; the explicit "Save all fields"
     * button below still reports success/failure. */
    function persistEditorFields(silent) {
      return api("/api/template/fields", {
        method: "POST",
        body: JSON.stringify({ field_rects: state.editor.fieldRects }),
      }).then(function (res) {
        if (res.ok) {
          state.fieldRects = res.field_rects || state.editor.fieldRects.slice();
          renderFields();
          updateFontLabel();
          if (!silent) toast("Fields saved — visible on the Rx tab", "success");
        } else if (!silent) {
          toast(res.error || "Error", "error");
        }
        return res;
      }).catch(function (e) {
        if (!silent) toast("Save failed: " + e.message, "error");
      });
    }

    on($("#btnSaveFields"), "click", function () {
      persistEditorFields(false);
    });

    on($("#btnClearFields"), "click", function () {
      if (!confirm("Clear all fields?")) return;
      state.editor.fieldRects = [];
      state.editor.selectedIdx = -1;
      renderFieldList();
      renderEditorFields();
    });

    on($("#btnEditSelectedField"), "click", function () {
      var idx = state.editor.selectedIdx;
      if (idx < 0 || idx >= state.editor.fieldRects.length) {
        toast("Select a field first", "error");
        return;
      }
      var fr = state.editor.fieldRects[idx];
      state.editor.editingIdx = idx;
      state.editor.pendingRect = null;
      openFieldNameDialog({
        name: fr.field,
        font_mode: fr.font_mode || "auto",
        font_size: fr.font_size || 12,
      });
    });

    on($("#btnSavePaperSize"), "click", function () {
      var w = parseFloat(($("#paperWidthMm") || {}).value) || 0;
      var h = parseFloat(($("#paperHeightMm") || {}).value) || 0;
      var m = parseFloat(($("#paperMarginMm") || {}).value) || 0;
      api("/api/print_settings", {
        method: "POST",
        body: JSON.stringify({ paper_width_mm: w, paper_height_mm: h, margin_mm: m }),
      }).then(function (res) {
        if (res.ok) {
          state.printSettings = res.print_settings;
          toast(w > 0 && h > 0 ? "Paper size saved — printing will be exact" : "Paper size cleared — printing falls back to A4", "success");
        } else {
          toast(res.error || "Error", "error");
        }
      }).catch(function (e) { toast("Save failed: " + e.message, "error"); });
    });

    on($("#btnFieldTest"), "click", function () {
      if (!state.editor.fieldRects.length) {
        toast("Add fields first", "error");
        return;
      }
      var sample = {};
      state.editor.fieldRects.forEach(function (fr) {
        if (fr.field.indexOf("drug_") === 0) {
          sample[fr.field] = "Tab Sample 500mg\n1×3 - Morning - After meal - N: 1";
        } else if (fr.field === "patient_name") sample[fr.field] = "Ali Rezaei";
        else if (fr.field === "age") sample[fr.field] = "34";
        else if (fr.field === "gender") sample[fr.field] = "M";
        else if (fr.field === "date") sample[fr.field] = new Date().toISOString().slice(0, 10);
        else if (fr.field === "diagnosis") sample[fr.field] = "Hypertension";
        else if (fr.field === "bp") sample[fr.field] = "120/80";
        else if (fr.field === "heart_rate") sample[fr.field] = "72";
        else if (fr.field === "temperature") sample[fr.field] = "37.0";
        else if (fr.field === "spo2") sample[fr.field] = "98%";
        else sample[fr.field] = "[" + fr.field + "]";
      });
      // Preview the current (possibly unsaved) layout without persisting it —
      // field_rects is sent straight through to render_preview as a one-off
      // override, so a test never overwrites the real saved template.
      fetch("/api/render_preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fields: sample, field_rects: state.editor.fieldRects }),
      }).then(function (r) {
        if (!r.ok) throw new Error("Preview failed");
        return r.blob();
      }).then(function (blob) {
        var url = URL.createObjectURL(blob);
        var img = $("#historyImg");
        if (img) img.src = url;
        var title = $("#historyModalTitle");
        if (title) title.textContent = "Field Test Preview";
        openModal("historyModal");
      }).catch(function (e) {
        toast("Field test failed: " + e.message, "error");
      });
    });
  }

  // ─── Personal handwriting glyphs ───
  // The backend (server.py) has always had a full handwriting subsystem:
  // /api/handwriting stores per-character stroke samples and render
  // settings, and _draw_handwritten_text() already uses them when printing
  // a prescription — but until now nothing in this UI ever called those
  // endpoints, so the feature was permanently unreachable. This section is
  // the missing frontend for it. Unlike a full ink canvas, there is no
  // recognition step here: the doctor writes ONE known character at a
  // time and we save the raw strokes verbatim, to be replayed (scaled to
  // fit) wherever that character appears in a printed field later.
  var hw = { glyphs: {}, curChar: null };
  var hwCtx = null;
  var hwDrawing = false, hwLast = null, hwStrokes = [], hwCurStroke = null;

  function hwCanvasPos(e) {
    var c = $("#hwCanvas");
    var r = c.getBoundingClientRect();
    var scaleX = c.width / Math.max(1, r.width);
    var scaleY = c.height / Math.max(1, r.height);
    var src = e.touches ? e.touches[0] : e;
    return { x: (src.clientX - r.left) * scaleX, y: (src.clientY - r.top) * scaleY };
  }

  function clearHwCanvas() {
    var c = $("#hwCanvas");
    if (!hwCtx || !c) return;
    hwCtx.clearRect(0, 0, c.width, c.height);
    hwStrokes = [];
    hwCurStroke = null;
  }

  function bindHandwriting() {
    var canvas = $("#hwCanvas");
    if (!canvas) return;
    hwCtx = canvas.getContext("2d");

    on(canvas, "pointerdown", function (e) {
      e.preventDefault();
      try { canvas.setPointerCapture(e.pointerId); } catch (err) {}
      var p = hwCanvasPos(e);
      hwDrawing = true; hwLast = p;
      hwCtx.strokeStyle = "#1a1a1a";
      hwCtx.lineWidth = 3;
      hwCtx.lineCap = "round";
      hwCtx.lineJoin = "round";
      // Normalize to the unit square as we go — this is exactly the
      // coordinate space _draw_handwritten_text() expects on the server,
      // so no conversion is needed when we PUT these strokes.
      hwCurStroke = [{ x: p.x / canvas.width, y: p.y / canvas.height }];
    });
    on(canvas, "pointermove", function (e) {
      if (!hwDrawing) return;
      e.preventDefault();
      var p = hwCanvasPos(e);
      hwCtx.beginPath();
      hwCtx.moveTo(hwLast.x, hwLast.y);
      hwCtx.lineTo(p.x, p.y);
      hwCtx.stroke();
      hwLast = p;
      if (hwCurStroke) hwCurStroke.push({ x: p.x / canvas.width, y: p.y / canvas.height });
    });
    function endHw(e) {
      if (!hwDrawing) return;
      e.preventDefault();
      hwDrawing = false; hwLast = null;
      try { canvas.releasePointerCapture(e.pointerId); } catch (err) {}
      if (hwCurStroke && hwCurStroke.length >= 2) hwStrokes.push(hwCurStroke);
      hwCurStroke = null;
    }
    on(canvas, "pointerup", endHw);
    on(canvas, "pointercancel", endHw);

    on($("#btnHwClear"), "click", clearHwCanvas);

    on($("#btnHwSaveGlyph"), "click", function () {
      var ch = ($("#hwCharInput").value || "").trim();
      if (!ch) { toast("Write one character in the box", "error"); return; }
      if (!hwStrokes.length) { toast("Nothing drawn on the canvas", "error"); return; }
      api("/api/handwriting/glyph", {
        method: "PUT",
        body: JSON.stringify({ char: ch, strokes: hwStrokes }),
      }).then(function () {
        toast("Character «" + ch + "» saved", "success");
        clearHwCanvas();
        $("#hwCharInput").value = "";
        loadHandwriting();
      }).catch(function (e) { toast("Save failed: " + e.message, "error"); });
    });

    on($("#btnSaveHwSettings"), "click", function () {
      var settings = {
        enabled: !!$("#hwEnabled").checked,
        ink_color: $("#hwInkColor").value || "#1a1a1a",
        stroke_width: parseFloat($("#hwStrokeWidth").value) || 2.2,
        char_spacing: parseFloat($("#hwCharSpacing").value),
        line_height: parseFloat($("#hwLineHeight").value) || 1.15,
      };
      if (isNaN(settings.char_spacing)) settings.char_spacing = 0.12;
      api("/api/handwriting", {
        method: "POST",
        body: JSON.stringify({ settings: settings }),
      }).then(function () {
        toast("Handwriting settings saved", "success");
      }).catch(function (e) { toast("Save failed: " + e.message, "error"); });
    });
  }

  function renderHwGlyphList() {
    var ul = $("#hwGlyphList");
    var countEl = $("#hwGlyphCount");
    if (!ul) return;
    ul.innerHTML = "";
    var chars = Object.keys(hw.glyphs).sort();
    if (countEl) countEl.textContent = toPersianDigitsSafe(chars.length);
    chars.forEach(function (ch) {
      var li = document.createElement("li");
      var tag = document.createElement("span");
      tag.className = "hw-char";
      tag.textContent = ch;
      var label = document.createElement("span");
      label.textContent = (hw.glyphs[ch].strokes || []).length + " strokes";
      var del = document.createElement("button");
      del.type = "button";
      del.textContent = "×";
      on(del, "click", function () {
        api("/api/handwriting/glyph", {
          method: "DELETE",
          body: JSON.stringify({ char: ch }),
        }).then(function () { loadHandwriting(); }).catch(function (e) { toast(e.message, "error"); });
      });
      li.appendChild(tag);
      li.appendChild(label);
      li.appendChild(del);
      ul.appendChild(li);
    });
  }
  // Small helper — the rest of the app doesn't need Persian-digit counts,
  // so this stays local instead of a global toPersianDigits utility.
  function toPersianDigitsSafe(n) {
    var map = "0123456789";
    return String(n).replace(/[0-9]/g, function (d) { return map[+d]; });
  }

  function loadHandwriting() {
    api("/api/handwriting").then(function (data) {
      hw.glyphs = data.glyphs || {};
      var s = data.settings || {};
      if ($("#hwEnabled")) $("#hwEnabled").checked = !!s.enabled;
      if ($("#hwInkColor")) $("#hwInkColor").value = s.ink_color || "#1a1a1a";
      if ($("#hwStrokeWidth")) $("#hwStrokeWidth").value = s.stroke_width != null ? s.stroke_width : 2.2;
      if ($("#hwCharSpacing")) $("#hwCharSpacing").value = s.char_spacing != null ? s.char_spacing : 0.12;
      if ($("#hwLineHeight")) $("#hwLineHeight").value = s.line_height != null ? s.line_height : 1.15;
      renderHwGlyphList();
    }).catch(function (e) { toast("Handwriting load failed: " + e.message, "error"); });
  }

  // ─── Modals close ───
  function bindModals() {
    $$("[data-close]").forEach(function (el) {
      on(el, "click", function () {
        var id = el.getAttribute("data-close");
        if (id === "preview") closeModal("previewModal");
        if (id === "history") closeModal("historyModal");
        if (id === "fieldName") {
          state.editor.pendingRect = null;
          closeModal("fieldNameModal");
          renderEditorFields();
        }

      });
    });
  }

  // ─── Boot ───
  
  // Expose to RxRecognizer
  window.RxApi = api;
  window.RxToast = toast;

  // ═══════════════════════════════════════════════════════════════════════
  // Ink recognition — coherent logic for continuous medical handwriting
  // ═══════════════════════════════════════════════════════════════════════
  //
  // Goals:
  //   • Multi-stroke letters (A, E, F, t, f, K…) must stay ONE character
  //   • Next letter commits as soon as the pen clearly starts beside it
  //   • Recognition never blocks the pen (background queue)
  //   • A late second stroke after a premature idle commit is rolled back
  //
  // Signals (priority):
  //   1) Pen-down near last committed letter within ROLLBACK_WINDOW → undo + merge
  //   2) Pen-down clearly beside current live group → spatial commit of that group
  //   3) Pen-up: adaptive idle (long after 1st stroke, shorter after 2+)
  //   4) Manual 🔍 button
  //
  var ink = {
    drawing: false,
    last: null,
    hasStroke: false,
    strokes: [],          // live point-lists for current letter group
    cur: null,
    gen: 0,               // increments each commit; used as job id
    recognizeTimer: null,
    mode: "write",
    ctx: null,
    queue: [],
    processing: false,
    pendingJobs: 0,
    lastStrokeEndAt: 0,
    strokeCountInGroup: 0,
    // Last applied recognition result — for multi-stroke rollback
    pending: null,        // { jobId, field, text, bbox, ts, imgData, w, h, pointStrokes }
    // Last committed letter, kept regardless of commit reason — feeds the
    // handwriting-learning system (see learnFromCommit)
    lastCommit: null,     // { jobId, field, text, bbox, ts, imgData, w, h, pointStrokes, learned }
    // Jobs whose results must be discarded (rolled back / superseded)
    cancelled: {}         // { [jobId]: true }
  };

  // Timing: kept only as a fallback for single-stroke letters (o, c, l…)
  // where nothing else ever triggers a commit. Splitting between letters is
  // now decided spatially (see isNewLetterStart / clusterStrokesToLetters)
  // so the user should no longer need to pause before the next letter.
  var IDLE_AFTER_FIRST_STROKE_MS = 900;
  var IDLE_AFTER_MORE_STROKES_MS = 450;
  // Spatial: how close a new pen-down must be to an EXISTING STROKE (not the
  // whole group's bbox) to count as "still the same letter". Multi-stroke
  // letters (A crossbar, t bar, i dot, second stroke of E/F/K) start near
  // one particular stroke already on the canvas, regardless of how wide the
  // group's overall bounding box has grown — so proximity is checked
  // per-stroke, which is what lets fast, closely-spaced writing still split
  // correctly into separate letters.
  var NEW_LETTER_PAD_RATIO_X = 0.28;
  var NEW_LETTER_PAD_RATIO_Y = 0.32;
  var MIN_CHAR_SIZE_PX = 16;
  // After auto-commit, allow a late second stroke of the SAME letter
  // Late second stroke of SAME letter (crossbar of A, etc.) — keep SHORT
  // so sequential next letters are not wrongly merged.
  var ROLLBACK_WINDOW_MS = 850;
  var ROLLBACK_PAD_RATIO = 0.28;
  // Double-tap / double-click → insert space
  var TAP_MAX_DURATION_MS = 220;
  var TAP_MAX_MOVE_PX = 8;
  var DOUBLE_TAP_WINDOW_MS = 420;
  ink._downTime = 0;
  ink._downPos = null;
  ink._lastTap = null;

  function setRecognizeStatus(msg, cls) {
    var el = $("#recognizeStatus");
    if (!el) return;
    el.textContent = msg || "";
    el.className = "write-hint" + (cls ? " " + cls : "");
  }

  function resizeInkCanvas() {
    var canvas = $("#inkCanvas");
    var img = $("#templateImg");
    if (!canvas || !img || !img.naturalWidth) return;
    var w = img.clientWidth, h = img.clientHeight;
    if (w < 4 || h < 4) return;
    if (canvas.width !== w || canvas.height !== h) {
      // Setting width/height clears pixels; drop stroke records so we never
      // recognize stale geometry against a blank canvas after zoom/resize.
      canvas.width = w;
      canvas.height = h;
      ink.hasStroke = false;
      ink.strokes = [];
      ink.cur = null;
      ink.strokeCountInGroup = 0;
      ink.drawing = false;
      ink.last = null;
      ink.gen++;
      clearTimeout(ink.recognizeTimer);
    }
    ink.ctx = canvas.getContext("2d");
    if (ink.ctx) ink.ctx.globalCompositeOperation = "source-over";
  }

  function clearInk(reset) {
    var canvas = $("#inkCanvas");
    if (!ink.ctx || !canvas) return;
    // Always restore normal drawing mode (erase leaves destination-out on)
    ink.ctx.globalCompositeOperation = "source-over";
    ink.ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (reset) {
      ink.hasStroke = false;
      ink.strokes = [];
      ink.cur = null;
      ink.strokeCountInGroup = 0;
      ink.gen++;
      ink.drawing = false;
      ink.last = null;
    }
  }

  function updateInkCapture() {
    var canvas = $("#inkCanvas");
    if (!canvas) return;
    // Both write and erase need pointer events on the ink layer
    var on = !!state.activeField && (ink.mode === "write" || ink.mode === "erase");
    canvas.classList.toggle("capturing", on);
    canvas.style.cursor = ink.mode === "erase" ? "cell" : "crosshair";
  }

  function inkPos(e) {
    var c = $("#inkCanvas");
    var r = c.getBoundingClientRect();
    var scaleX = c.width / Math.max(1, r.width);
    var scaleY = c.height / Math.max(1, r.height);
    var src = e.touches ? e.touches[0] : e;
    return { x: (src.clientX - r.left) * scaleX, y: (src.clientY - r.top) * scaleY };
  }

  function strokesToBBoxList(strokes) {
    var out = [];
    (strokes || []).forEach(function (pts) {
      if (!pts || !pts.length) return;
      var x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (var i = 0; i < pts.length; i++) {
        var p = pts[i];
        if (p.x < x0) x0 = p.x;
        if (p.y < y0) y0 = p.y;
        if (p.x > x1) x1 = p.x;
        if (p.y > y1) y1 = p.y;
      }
      if (isFinite(x0)) out.push({ x0: x0, y0: y0, x1: x1, y1: y1 });
    });
    return out;
  }

  function strokesBBox(strokes) {
    var boxes = strokesToBBoxList(strokes);
    if (!boxes.length) return null;
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    boxes.forEach(function (b) {
      if (b.x0 < minX) minX = b.x0;
      if (b.y0 < minY) minY = b.y0;
      if (b.x1 > maxX) maxX = b.x1;
      if (b.y1 > maxY) maxY = b.y1;
    });
    return { minX: minX, minY: minY, maxX: maxX, maxY: maxY };
  }

  function clonePointStrokes(strokes) {
    return (strokes || []).map(function (s) {
      return (s || []).map(function (p) { return { x: p.x, y: p.y }; });
    });
  }

  function pointNearBBox(bbox, x, y, padRatio) {
    if (!bbox) return false;
    var w = Math.max(MIN_CHAR_SIZE_PX, bbox.maxX - bbox.minX);
    var h = Math.max(MIN_CHAR_SIZE_PX, bbox.maxY - bbox.minY);
    var ref = Math.max(w, h);
    var pad = Math.max(12, ref * (padRatio != null ? padRatio : ROLLBACK_PAD_RATIO));
    return x >= bbox.minX - pad && x <= bbox.maxX + pad &&
           y >= bbox.minY - pad && y <= bbox.maxY + pad;
  }

  /**
   * Cluster strokes into letter groups by horizontal proximity.
   * Multi-stroke letters (A crossbar overlaps body in X) stay one cluster.
   */
  function clusterStrokesToLetters(strokes) {
    var boxes = strokesToBBoxList(strokes);
    if (!boxes.length) return [];
    // Keep original indices
    var indexed = boxes.map(function (b, i) { return { b: b, i: i }; });
    indexed.sort(function (a, c) { return a.b.x0 - c.b.x0; });
    var heights = boxes.map(function (b) { return b.y1 - b.y0 + 1; });
    var letterH = heights.reduce(function (a, c) { return a + c; }, 0) / heights.length;
    // Was 0.50 — wide enough to also swallow the START of the next letter
    // when writing at normal speed, so fast writing never split into
    // separate characters. 0.28 still keeps a multi-stroke letter's parts
    // (A crossbar, t bar) in one cluster since those overlap in X.
    var mergeGap = Math.max(10, letterH * 0.28);
    var clusters = [];
    var cur = { indices: [indexed[0].i], x0: indexed[0].b.x0, x1: indexed[0].b.x1 };
    for (var k = 1; k < indexed.length; k++) {
      var s = indexed[k];
      if (s.b.x0 <= cur.x1 + mergeGap) {
        cur.x1 = Math.max(cur.x1, s.b.x1);
        cur.indices.push(s.i);
      } else {
        clusters.push(cur);
        cur = { indices: [s.i], x0: s.b.x0, x1: s.b.x1 };
      }
    }
    clusters.push(cur);
    return clusters;
  }

  /**
   * Is pen-down at (x,y) a NEW letter relative to the live stroke group?
   * Checked against each individual stroke already in the group — not the
   * group's overall bounding box — so a wide multi-stroke letter (K, A, E…)
   * doesn't create a huge "same letter" zone that swallows the next letter
   * when writing quickly. Purely spatial: no elapsed-time requirement, so
   * there's no need to pause before starting the next letter.
   */
  function isNewLetterStart(strokes, x, y, now) {
    var boxes = strokesToBBoxList(strokes);
    if (!boxes.length) return false;

    for (var i = 0; i < boxes.length; i++) {
      var b = boxes[i];
      var w = Math.max(MIN_CHAR_SIZE_PX, b.x1 - b.x0);
      var h = Math.max(MIN_CHAR_SIZE_PX, b.y1 - b.y0);
      var ref = Math.max(w, h * 0.7);
      var padX = Math.max(8, ref * NEW_LETTER_PAD_RATIO_X);
      var padY = Math.max(10, ref * NEW_LETTER_PAD_RATIO_Y);
      if (x >= b.x0 - padX && x <= b.x1 + padX &&
          y >= b.y0 - padY && y <= b.y1 + padY) {
        return false; // near an existing stroke of this letter -> same letter
      }
    }
    return true;
  }

  /**
   * Cancel a job so its result is never applied (rollback / superseded).
   */
  function cancelJob(jobId) {
    if (jobId == null) return;
    ink.cancelled[jobId] = true;
    // Drop from queue if not yet started
    ink.queue = ink.queue.filter(function (j) {
      if (j.id === jobId) {
        ink.pendingJobs = Math.max(0, ink.pendingJobs - 1);
        return false;
      }
      return true;
    });
  }

  /**
   * Undo last auto-commit when a late second stroke of the same letter arrives.
   * Also cancels the in-flight/queued job that produced that commit so it
   * cannot re-append the character after rollback.
   */
  function maybeRollbackPending(x, y) {
    var pc = ink.pending;
    if (!pc) return false;
    if (Date.now() - pc.ts > ROLLBACK_WINDOW_MS) {
      ink.pending = null;
      return false;
    }
    if (pc.field !== state.activeField) return false;
    if (!pc.bbox) { ink.pending = null; return false; }

    var bw = pc.bbox.maxX - pc.bbox.minX + 1;
    var bh = pc.bbox.maxY - pc.bbox.minY + 1;
    // LTR next letter: clearly to the RIGHT of previous glyph → LOCK previous, no merge
    if (x > pc.bbox.maxX + Math.max(8, bw * 0.22)) {
      ink.pending = null;
      return false;
    }
    // Far left / far away → lock
    if (x < pc.bbox.minX - Math.max(10, bw * 0.40) ||
        y < pc.bbox.minY - Math.max(10, bh * 0.45) ||
        y > pc.bbox.maxY + Math.max(10, bh * 0.45)) {
      ink.pending = null;
      return false;
    }
    // Only merge if stroke starts ON the previous letter body (crossbar / second stroke)
    var pad = Math.max(5, Math.min(bw, bh) * ROLLBACK_PAD_RATIO);
    if (x < pc.bbox.minX - pad || x > pc.bbox.maxX + pad ||
        y < pc.bbox.minY - pad || y > pc.bbox.maxY + pad) {
      return false;
    }

    // Invalidate recognition job so it cannot re-apply after this undo
    cancelJob(pc.jobId);

    // Remove committed text
    var cur = state.fields[pc.field] || "";
    if (pc.text && cur.slice(-pc.text.length) === pc.text) {
      state.fields[pc.field] = cur.slice(0, -pc.text.length);
      if (state.activeField === pc.field) {
        setWriteInputValue(state.fields[pc.field]);
      }
      renderFields();
    }

    // Restore previous ink under the new stroke (only if canvas size matches)
    var canvas = $("#inkCanvas");
    if (canvas && ink.ctx && pc.imgData &&
        pc.w === canvas.width && pc.h === canvas.height) {
      try {
        ink.ctx.putImageData(pc.imgData, 0, 0);
      } catch (e) {
        console.warn("[RxSuite] rollback putImageData", e);
      }
    }

    ink.strokes = clonePointStrokes(pc.pointStrokes);
    ink.hasStroke = ink.strokes.length > 0;
    ink.strokeCountInGroup = ink.strokes.length;
    ink.pending = null;
    setRecognizeStatus("Same letter continued — next stroke added", "ready");
    return true;
  }

  function scheduleRecognize() {
    clearTimeout(ink.recognizeTimer);
    if (!ink.hasStroke || !ink.strokes.length) return;
    var wait = (ink.strokeCountInGroup <= 1)
      ? IDLE_AFTER_FIRST_STROKE_MS
      : IDLE_AFTER_MORE_STROKES_MS;
    setRecognizeStatus(
      ink.strokeCountInGroup <= 1
        ? "If this letter needs another stroke, draw it now…"
        : (ink.pendingJobs > 0 ? "Recognition queued…" : "Ready"),
      "ready"
    );
    ink.recognizeTimer = setTimeout(function () {
      commitCurrentGroup("idle");
    }, wait);
  }

  /**
   * Snapshot live group → queue recognition job → free canvas for next letter.
   * keepStrokeIndices: original indices to leave on the canvas (progressive).
   */
  function commitCurrentGroup(reason, keepStrokeIndices) {
    clearTimeout(ink.recognizeTimer);
    if (!ink.hasStroke || !ink.strokes.length) return;
    if (!state.activeField) return;
    var canvas = $("#inkCanvas");
    if (!canvas || !ink.ctx) return;
    if (canvas.width < 4 || canvas.height < 4) return;

    var w = canvas.width, h = canvas.height;
    var fullImg;
    try {
      fullImg = ink.ctx.getImageData(0, 0, w, h);
    } catch (e) {
      console.warn("[RxSuite] getImageData failed", e);
      return;
    }

    var keepSet = null;
    var strokesForJob = ink.strokes;
    if (keepStrokeIndices && keepStrokeIndices.length) {
      keepSet = {};
      keepStrokeIndices.forEach(function (i) { keepSet[i] = true; });
      strokesForJob = ink.strokes.filter(function (_, i) { return !keepSet[i]; });
      if (!strokesForJob.length) return;
    }

    // Image for the job: full canvas, or redraw of only committed strokes
    var jobImg = fullImg;
    if (keepSet) {
      var tmp = document.createElement("canvas");
      tmp.width = w;
      tmp.height = h;
      var tctx = tmp.getContext("2d");
      tctx.clearRect(0, 0, w, h);
      tctx.strokeStyle = "#1a1a1a";
      tctx.lineWidth = 2.6;
      tctx.lineCap = "round";
      tctx.lineJoin = "round";
      strokesForJob.forEach(function (pts) {
        if (!pts || !pts.length) return;
        tctx.beginPath();
        tctx.moveTo(pts[0].x, pts[0].y);
        for (var i = 1; i < pts.length; i++) tctx.lineTo(pts[i].x, pts[i].y);
        if (pts.length === 1) {
          tctx.arc(pts[0].x, pts[0].y, 1.5, 0, Math.PI * 2);
          tctx.fillStyle = "#1a1a1a";
          tctx.fill();
        } else {
          tctx.stroke();
        }
      });
      jobImg = tctx.getImageData(0, 0, w, h);
    }

    var jobId = ++ink.gen;
    var pointSnap = clonePointStrokes(strokesForJob);
    var job = {
      id: jobId,
      field: state.activeField,
      imgData: jobImg,
      w: w,
      h: h,
      strokes: strokesToBBoxList(strokesForJob),
      pointStrokes: pointSnap,
      bbox: strokesBBox(strokesForJob),
      reason: reason || "idle"
    };

    // Update live canvas
    if (keepSet) {
      ink.ctx.clearRect(0, 0, w, h);
      ink.strokes = ink.strokes.filter(function (_, i) { return keepSet[i]; });
      ink.strokeCountInGroup = ink.strokes.length;
      ink.hasStroke = ink.strokes.length > 0;
      ink.ctx.strokeStyle = "#1a1a1a";
      ink.ctx.lineWidth = 2.6;
      ink.ctx.lineCap = "round";
      ink.ctx.lineJoin = "round";
      ink.strokes.forEach(function (pts) {
        if (!pts || !pts.length) return;
        ink.ctx.beginPath();
        ink.ctx.moveTo(pts[0].x, pts[0].y);
        for (var i = 1; i < pts.length; i++) ink.ctx.lineTo(pts[i].x, pts[i].y);
        ink.ctx.stroke();
      });
    } else {
      ink.ctx.clearRect(0, 0, w, h);
      ink.hasStroke = false;
      ink.strokes = [];
      ink.cur = null;
      ink.strokeCountInGroup = 0;
    }

    // Cap queue so long sessions cannot accumulate unbounded ImageData
    var droppedAny = false;
    while (ink.queue.length >= 6) {
      var dropped = ink.queue.shift();
      if (dropped) {
        ink.cancelled[dropped.id] = true;
        ink.pendingJobs = Math.max(0, ink.pendingJobs - 1);
        dropped.imgData = null;
        dropped.pointStrokes = null;
        droppedAny = true;
      }
    }
    if (droppedAny) {
      // Writing outpaced recognition and a letter was discarded unread.
      // This must never fail silently in a prescription app.
      toast("نوشتن سریع‌تر از تشخیص بود — یک حرف رد شد؛ لطفاً بررسی و دوباره وارد کنید", "error");
    }
    // Prune cancelled map if it grows
    if (ink.cancelled && Object.keys(ink.cancelled).length > 40) {
      ink.cancelled = {};
    }
    ink.pendingJobs++;
    ink.queue.push(job);
    setRecognizeStatus(
      "Recognizing… (" + ink.pendingJobs + ")" +
        (reason === "spatial" ? " · next letter" : reason === "cluster" ? " · cluster" : ""),
      "busy"
    );
    drainRecognizeQueue();
  }

  /** Pen-up: if ≥2 letter clusters, commit finished ones, keep the rightmost. */
  function progressiveCommitCompletedClusters() {
    var clusters = clusterStrokesToLetters(ink.strokes);
    if (clusters.length < 2) return false;
    // Keep only the last cluster on canvas
    var last = clusters[clusters.length - 1];
    var keepList = last.indices.slice();
    // Safety: if "completed" part has no strokes, abort
    var total = ink.strokes.length;
    if (keepList.length >= total) return false;
    commitCurrentGroup("cluster", keepList);
    return true;
  }

  function drainRecognizeQueue() {
    if (ink.processing) return;
    var job = null;
    while (ink.queue.length) {
      job = ink.queue.shift();
      if (ink.cancelled[job.id]) {
        delete ink.cancelled[job.id];
        ink.pendingJobs = Math.max(0, ink.pendingJobs - 1);
        job = null;
        continue;
      }
      break;
    }
    if (!job) {
      if (ink.pendingJobs <= 0) {
        ink.pendingJobs = 0;
        if (!ink.hasStroke) {
          setRecognizeStatus(
            "Ready — finish multi-stroke letters; start the next letter slightly aside",
            ""
          );
        }
      }
      return;
    }
    ink.processing = true;
    runRecognizeJob(job).then(function () {
      ink.pendingJobs = Math.max(0, ink.pendingJobs - 1);
      ink.processing = false;
      drainRecognizeQueue();
    }).catch(function () {
      ink.pendingJobs = Math.max(0, ink.pendingJobs - 1);
      ink.processing = false;
      drainRecognizeQueue();
    });
  }

  function runRecognizeJob(job) {
    // Discard if cancelled after being dequeued
    if (ink.cancelled[job.id]) {
      delete ink.cancelled[job.id];
      return Promise.resolve();
    }
    var R = window.RxRecognizer;
    if (!R) {
      setRecognizeStatus("Recognition engine not loaded", "err");
      return Promise.resolve();
    }
    var overall = R.findInkBBox(job.imgData, job.w, job.h);
    if (!overall) return Promise.resolve();

    var crop = document.createElement("canvas");
    var pad = 10;
    var cw = overall.maxX - overall.minX + 1 + pad * 2;
    var ch = overall.maxY - overall.minY + 1 + pad * 2;
    crop.width = Math.max(16, cw);
    crop.height = Math.max(16, ch);
    var cctx = crop.getContext("2d");
    cctx.fillStyle = "#ffffff";
    cctx.fillRect(0, 0, crop.width, crop.height);
    var tmp = document.createElement("canvas");
    tmp.width = job.w;
    tmp.height = job.h;
    tmp.getContext("2d").putImageData(job.imgData, 0, 0);
    cctx.drawImage(
      tmp,
      overall.minX - pad, overall.minY - pad, cw, ch,
      0, 0, cw, ch
    );

    return R.recognizeAll(job.imgData, job.w, job.h, overall, job.strokes, crop, job.pointStrokes)
      .then(function (res) {
        if (ink.cancelled[job.id]) {
          delete ink.cancelled[job.id];
          return;
        }
        var text = (res && res.text) || "";
        // Single-letter groups: prefer first char if engine over-segmented
        if (text.length > 2 && job.bbox) {
          var aspect =
            (job.bbox.maxX - job.bbox.minX + 1) /
            Math.max(1, job.bbox.maxY - job.bbox.minY + 1);
          if (aspect < 1.45) text = text.charAt(0);
        }
        var target = job.field;
        if (!target) return;

        if (!text) {
          // Nothing crossed the confidence bar — never guess-and-type a
          // meaningless or unclear stroke. Offer the best per-engine guesses
          // (if any) as taps in the candidate bar instead; the field stays
          // untouched until the doctor either picks one or rewrites it.
          var bar0 = $("#candidateBar");
          var sugg = (res && res.suggested) || null;
          // Snapshot the stroke data now — job.imgData/pointStrokes get
          // cleared below, but a tap on a suggestion can happen seconds
          // later and still needs the original ink to learn from.
          var suggBbox = job.bbox, suggImgData = job.imgData,
              suggW = job.w, suggH = job.h,
              suggStrokes = job.pointStrokes || [];
          if (sugg && sugg.length && bar0) {
            setRecognizeStatus("Not recognized — tap the closest match, or rewrite it", "err");
            bar0.innerHTML = "";
            bar0.classList.remove("hidden");
            sugg.slice(0, 5).forEach(function (c) {
              var b = document.createElement("button");
              b.type = "button";
              b.className = "cand-btn";
              b.textContent = c.char || c.text || "";
              on(b, "click", function () {
                var ch = c.char || c.text || "";
                var cur = state.fields[target] || "";
                state.fields[target] = cur + ch;
                if (state.activeField === target) {
                  setWriteInputValue(state.fields[target]);
                }
                renderFields();
                // The doctor explicitly confirmed this shape means `ch`,
                // so it's safe to learn from it — unlike auto-typing it,
                // this is a human decision, not a guess.
                try {
                  learnFromCommit({
                    field: target,
                    bbox: suggBbox,
                    imgData: suggImgData,
                    w: suggW,
                    h: suggH,
                    pointStrokes: suggStrokes
                  }, ch);
                } catch (err) { console.warn(err); }
                bar0.classList.add("hidden");
              });
              bar0.appendChild(b);
            });
          } else {
            setRecognizeStatus("Not recognized — rewrite or type", "err");
            if (bar0) bar0.classList.add("hidden");
          }
          job.imgData = null;
          job.pointStrokes = null;
          return;
        }

        var prev = state.fields[target] || "";
        state.fields[target] = prev + text;
        if (state.activeField === target) {
          setWriteInputValue(state.fields[target]);
        }
        renderFields();

        // Commit buffer: kept for EVERY commit reason (unlike ink.pending
        // below, which is reason-gated for the rollback feature only). This
        // is what lets a manual correction tap (candidate bar below) learn
        // from spatial/cluster commits too — the normal, everyday case.
        // Nothing here is learned automatically; only an explicit tap on a
        // candidate saves a sample (see the candidate-bar click handler).
        ink.lastCommit = {
          jobId: job.id,
          field: target,
          text: text,
          bbox: job.bbox,
          ts: Date.now(),
          imgData: job.imgData,
          w: job.w,
          h: job.h,
          pointStrokes: job.pointStrokes || [],
          learned: false
        };

        // Enable multi-stroke rollback ONLY briefly (crossbar of A, etc.).
        // Spatial / next-letter commits are locked immediately so the next
        // glyph never merges into the previous recognition.
        if (job.reason === "spatial" || job.reason === "cluster") {
          ink.pending = null;
        } else {
          ink.pending = {
            jobId: job.id,
            field: target,
            text: text,
            bbox: job.bbox,
            ts: Date.now(),
            imgData: job.imgData,
            w: job.w,
            h: job.h,
            pointStrokes: job.pointStrokes || []
          };
          // Hard lock after the rollback window — sequential letters stay separate
          var lockId = job.id;
          setTimeout(function () {
            if (ink.pending && ink.pending.jobId === lockId) {
              ink.pending = null;
            }
          }, ROLLBACK_WINDOW_MS + 40);
        }

        // Free heavy buffers from the job object itself; pending/lastCommit
        // keep their own copies only for their short windows, then drop them.
        job.imgData = null;
        job.pointStrokes = null;
        setTimeout(function () {
          if (ink.pending && ink.pending.jobId === job.id) {
            ink.pending.imgData = null;
            ink.pending.pointStrokes = null;
          }
        }, 1800);
        setTimeout(function () {
          if (ink.lastCommit && ink.lastCommit.jobId === job.id) {
            ink.lastCommit.imgData = null;
            ink.lastCommit.pointStrokes = null;
          }
        }, 1800);

        var tag =
          res.engine === "cnn" ? "AI" :
          res.engine === "profile" ? "sample" :
          res.engine === "geometry" ? "shape" :
          res.engine === "tesseract" ? "OCR" : (res.engine || "");
        setRecognizeStatus(
          "«" + text + "» ← " + tag +
            (ink.pendingJobs > 1 ? " · queue " + (ink.pendingJobs - 1) : ""),
          "ready"
        );

        var bar = $("#candidateBar");
        // Only worth a correction row when the top two guesses were a real
        // toss-up. The CNN always returns 3 candidates, so gating on length
        // alone (old behavior) popped the bar after almost every letter.
        var cand0 = res.charCandidates && res.charCandidates[0];
        var CAND_GAP_THRESHOLD = 0.22; // tune if it fires too often/rarely
        var candUncertain = !!(cand0 && cand0.length > 1 &&
          ((cand0[0].conf || 0) - (cand0[1].conf || 0)) < CAND_GAP_THRESHOLD);
        if (bar && candUncertain) {
          bar.innerHTML = "";
          bar.classList.remove("hidden");
          cand0.slice(0, 5).forEach(function (c) {
            var b = document.createElement("button");
            b.type = "button";
            b.className = "cand-btn";
            b.textContent = c.char || c.text || "";
            on(b, "click", function () {
              var ch = c.char || c.text || "";
              var cur = state.fields[target] || "";
              if (cur.length >= text.length &&
                  cur.slice(-text.length) === text) {
                state.fields[target] = cur.slice(0, -text.length) + ch;
              } else {
                state.fields[target] = cur + ch;
              }
              if (ink.pending && ink.pending.jobId === job.id) {
                ink.pending.text = ch;
              }
              if (state.activeField === target) {
                setWriteInputValue(state.fields[target]);
              }
              // Learn: save this ink as a personal sample for the chosen
              // character. Uses ink.lastCommit (not ink.pending) so this
              // works for spatial/cluster commits too, whose ink.pending
              // is already cleared for the rollback feature.
              if (ink.lastCommit && ink.lastCommit.jobId === job.id) {
                try { learnFromCommit(ink.lastCommit, ch); } catch (err) { console.warn(err); }
              }
              renderFields();
              bar.classList.add("hidden");
            });
            bar.appendChild(b);
          });
        } else if (bar) {
          bar.classList.add("hidden");
        }
      })
      .catch(function (err) {
        console.warn("[RxSuite] recognize job failed", err);
        setRecognizeStatus("Recognition error — use typing", "err");
      });
  }

  function triggerRecognize() {
    clearTimeout(ink.recognizeTimer);
    if (ink.hasStroke) commitCurrentGroup("manual");
  }



  // ─── Stage zoom + fit ───
  function fieldFontPt(fr, fieldH) {
    if (!fr) return 12;
    if (fr.font_mode === "auto") return Math.max(8, Math.round((fieldH || 20) * 0.55));
    return Math.max(6, Math.min(60, parseInt(fr.font_size, 10) || 12));
  }

  function updateFontLabel() {
    var lbl = $("#fontSizeLabel");
    if (!lbl) return;
    if (!state.activeField) { lbl.textContent = "—"; return; }
    var fr = null;
    for (var i = 0; i < state.fieldRects.length; i++) {
      if (state.fieldRects[i].field === state.activeField) { fr = state.fieldRects[i]; break; }
    }
    if (!fr) { lbl.textContent = "—"; return; }
    lbl.textContent = fieldFontPt(fr, fr.rect[3]) + "pt";
  }

  function stepFontSize(delta) {
    if (!state.activeField) { toast("Select a field first", "error"); return; }
    var fr = null;
    for (var i = 0; i < state.fieldRects.length; i++) {
      if (state.fieldRects[i].field === state.activeField) { fr = state.fieldRects[i]; break; }
    }
    if (!fr) return;
    var cur = fieldFontPt(fr, fr.rect[3]);
    var next = Math.max(6, Math.min(60, cur + delta));
    fr.font_mode = "manual";
    fr.font_size = next;
    updateFontLabel();
    renderFields();
    // Persist field settings (non-blocking)
    api("/api/template/fields", {
      method: "POST",
      body: JSON.stringify({ field_rects: state.fieldRects }),
    }).catch(function () {});
  }

  function resetFontSize() {
    if (!state.activeField) return;
    var fr = null;
    for (var i = 0; i < state.fieldRects.length; i++) {
      if (state.fieldRects[i].field === state.activeField) { fr = state.fieldRects[i]; break; }
    }
    if (!fr) return;
    fr.font_mode = "auto";
    updateFontLabel();
    renderFields();
    api("/api/template/fields", {
      method: "POST",
      body: JSON.stringify({ field_rects: state.fieldRects }),
    }).catch(function () {});
  }

  // ─── Numbers-only / Letters-only recognition lock ───
  // Only one can be active at a time; tapping the active one turns it back
  // off (back to unrestricted recognition). The recognizer itself enforces
  // the lock (see recognizer.js RxRecognizer.setCharMode) so every engine
  // (CNN, personal profile, geometry, Tesseract) only ever offers characters
  // from the selected class — this isn't just a post-hoc filter of results.
  function applyCharModeUI() {
    var numBtn = $("#btnModeNumbers");
    var letBtn = $("#btnModeLetters");
    if (numBtn) numBtn.classList.toggle("active", state.charMode === "digits");
    if (letBtn) letBtn.classList.toggle("active", state.charMode === "letters");
  }

  function setCharMode(mode) {
    state.charMode = (state.charMode === mode) ? null : mode;
    if (window.RxRecognizer && RxRecognizer.setCharMode) {
      RxRecognizer.setCharMode(state.charMode);
    }
    applyCharModeUI();
    var status =
      state.charMode === "digits" ? "Numbers-only recognition" :
      state.charMode === "letters" ? "Letters-only recognition" :
      "Recognizing letters and numbers";
    setRecognizeStatus(status, "ready");
  }

  function bindCharModeToggle() {
    on($("#btnModeNumbers"), "click", function () { setCharMode("digits"); });
    on($("#btnModeLetters"), "click", function () { setCharMode("letters"); });
    applyCharModeUI();
  }

  function clampZoom(z) {
    return Math.max(state.minZoom, Math.min(state.maxZoom, z));
  }

  function layoutStage() {
    var stage = $("#templateStage");
    var img = $("#templateImg");
    if (!stage || !img) return;
    var nw = state.imgNatural.w || img.naturalWidth || 800;
    var nh = state.imgNatural.h || img.naturalHeight || 1100;
    if (!nw || !nh) return;
    var s = state.baseScale * state.zoom;
    state.scale = s;
    var w = Math.round(nw * s), h = Math.round(nh * s);
    img.style.width = w + "px";
    img.style.height = h + "px";
    stage.style.width = w + "px";
    stage.style.height = h + "px";
    renderFields();
    try { resizeInkCanvas(); } catch (e) {}
    var zl = $("#zoomLabel");
    if (zl) zl.textContent = Math.round(state.zoom * 100) + "%";
  }

  function fitStage() {
    var wrap = $("#stageWrap");
    var img = $("#templateImg");
    if (!wrap || !img) return;
    var nw = img.naturalWidth || state.imgNatural.w || 800;
    var nh = img.naturalHeight || state.imgNatural.h || 1100;
    state.imgNatural = { w: nw, h: nh };
    var maxW = Math.max(240, wrap.clientWidth - 24);
    var maxH = Math.max(240, wrap.clientHeight - 24);
    state.baseScale = Math.min(maxW / nw, maxH / nh, 1.6);
    layoutStage();
  }

  function setZoom(z) { state.zoom = clampZoom(z); layoutStage(); }
  function zoomBy(factor) { setZoom(state.zoom * factor); }
  function resetZoom() { setZoom(1); }



  function loadBackupList() {
    api("/api/backup/list").then(function (data) {
      var ul = $("#backupList");
      if (!ul) return;
      ul.innerHTML = "";
      (data.backups || []).forEach(function (b) {
        var li = document.createElement("li");
        li.className = "suggest-item";
        var kb = Math.round((b.size || 0) / 1024);
        li.innerHTML = "<div><strong>" + b.filename + "</strong><div class='s-meta'>" + kb + " KB</div></div>";
        var a = document.createElement("a");
        a.href = "/api/backup/download/" + encodeURIComponent(b.filename);
        a.textContent = "Download";
        a.className = "btn sm ghost";
        a.style.marginInlineStart = "auto";
        li.appendChild(a);
        ul.appendChild(li);
      });
      if (!(data.backups || []).length) {
        ul.innerHTML = "<li class='hint-sm'>No backups yet</li>";
      }
    }).catch(function () {});
  }

  function runAutoBackup() {
    api("/api/backup/auto", { method: "POST", body: "{}" }).catch(function () {});
  }

  // ─── Prescriptions folder (History image storage) ───
  // Native folder change: a single native
  // "Choose Folder" dialog (QFileDialog.getExistingDirectory there;
  // pywebview's create_file_dialog(FOLDER_DIALOG) here) — no custom
  // in-page folder browser.
  function loadRxDirSetting() {
    api("/api/settings/prescriptions_dir").then(function (res) {
      var inp = $("#rxDirPath");
      if (inp) inp.value = res.path || "";
    }).catch(function () {});
  }

  function bindSettings() {
    on($("#btnSettings"), "click", function () {
      var modal = $("#settingsModal");
      if (modal) modal.classList.remove("hidden");
      loadBackupList();
      loadRxDirSetting();
      var hint = $("#rxDirHint");
      if (hint) hint.style.display = window.pywebview ? "none" : "block";
    });
    on($("#btnBrowseRxDir"), "click", function () {
      api("/api/fs/choose_folder", { method: "POST", body: "{}" })
        .then(function (res) {
          if (res.cancelled) return;
          if (!res.ok) { toast(res.error || "Failed", "error"); return; }
          if ($("#rxDirPath")) $("#rxDirPath").value = res.path || "";
          toast(
            "Prescriptions folder updated" +
              (res.imported ? " · indexed " + res.imported + " older file(s)" : ""),
            "success"
          );
        })
        .catch(function (e) { toast("Failed: " + e.message, "error"); });
    });
    on($("#btnResetRxDir"), "click", function () {
      api("/api/settings/prescriptions_dir", { method: "POST", body: JSON.stringify({ path: "" }) })
        .then(function (res) {
          if ($("#rxDirPath")) $("#rxDirPath").value = res.path || "";
          toast("Reset to default folder", "success");
        })
        .catch(function (e) { toast("Failed: " + e.message, "error"); });
    });
    on($("#btnManualBackup"), "click", function () {
      api("/api/backup", { method: "POST", body: JSON.stringify({ tag: "manual" }) })
        .then(function (res) {
          if (res.ok) { toast("Backup created: " + res.filename, "success"); loadBackupList(); }
          else toast(res.error || "Backup failed", "error");
        })
        .catch(function (e) { toast("Backup failed: " + e.message, "error"); });
    });
    on($("#btnRefreshBackups"), "click", loadBackupList);
    document.querySelectorAll('[data-close="settings"]').forEach(function (el) {
      on(el, "click", function () {
        var modal = $("#settingsModal");
        if (modal) modal.classList.add("hidden");
      });
    });
  }

  function bindZoomAndFont() {
    on($("#btnZoomIn"), "click", function () { zoomBy(1.2); });
    on($("#btnZoomOut"), "click", function () { zoomBy(1 / 1.2); });
    on($("#zoomLabel"), "click", resetZoom);
    on($("#btnFontInc"), "click", function () { stepFontSize(1); });
    on($("#btnFontDec"), "click", function () { stepFontSize(-1); });
    on($("#btnFontReset"), "click", resetFontSize);
    bindCharModeToggle();

    var wrap = $("#stageWrap");
    if (wrap) {
      if (wrap.addEventListener) {
        // Mouse wheel / trackpad over the prescription → zoom
        // (Ctrl optional; middle-scroll alone is enough for laptop use)
        wrap.addEventListener("wheel", function (e) {
          e.preventDefault();
          var factor = e.deltaY < 0 ? 1.1 : 1 / 1.1;
          if (e.ctrlKey) factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
          zoomBy(factor);
        }, { passive: false });
      }
      // Pinch zoom
      on(wrap, "pointerdown", function (e) {
        if (e.pointerType === "touch") state.activePointers[e.pointerId] = { x: e.clientX, y: e.clientY };
        var ids = Object.keys(state.activePointers);
        if (ids.length === 2) {
          var a = state.activePointers[ids[0]], b = state.activePointers[ids[1]];
          state.pinchStartDist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
          state.pinchStartZoom = state.zoom;
        }
      });
      on(wrap, "pointermove", function (e) {
        if (!state.activePointers[e.pointerId]) return;
        state.activePointers[e.pointerId] = { x: e.clientX, y: e.clientY };
        var ids = Object.keys(state.activePointers);
        if (ids.length === 2) {
          // Two-finger pinch: cancel any in-progress ink stroke
          if (ink.drawing) {
            ink.drawing = false;
            ink.cur = null;
          }
          var a = state.activePointers[ids[0]], b = state.activePointers[ids[1]];
          var dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
          setZoom(state.pinchStartZoom * (dist / (state.pinchStartDist || 1)));
        }
      });
      function clearPtr(e) { delete state.activePointers[e.pointerId]; }
      on(wrap, "pointerup", clearPtr);
      on(wrap, "pointercancel", clearPtr);
    }

    // Refit on resize of RX view (debounced; skip while stylus is down)
    var _fitT = null;
    on(window, "resize", function () {
      if (!($("#view-rx") && $("#view-rx").classList.contains("active"))) return;
      clearTimeout(_fitT);
      _fitT = setTimeout(function () {
        if (ink.drawing) return; // don't wipe mid-stroke
        fitStage();
      }, 180);
    });
  }



  /** When the doctor picks a candidate, store that ink as a personal sample
   * so the profile matcher improves for their handwriting over time. */
  function learnFromCommit(pc, ch) {
    ch = ch || (pc && pc.text);
    if (!ch || !pc || !pc.imgData || pc.learned) return;
    pc.learned = true;
    try {
      var c = document.createElement("canvas");
      c.width = pc.w; c.height = pc.h;
      c.getContext("2d").putImageData(pc.imgData, 0, 0);
      // Crop to bbox if available
      var dataUrl;
      if (pc.bbox) {
        var pad = 8;
        var bw = pc.bbox.maxX - pc.bbox.minX + 1 + pad * 2;
        var bh = pc.bbox.maxY - pc.bbox.minY + 1 + pad * 2;
        var crop = document.createElement("canvas");
        crop.width = Math.max(16, bw);
        crop.height = Math.max(16, bh);
        var cx = crop.getContext("2d");
        cx.fillStyle = "#fff";
        cx.fillRect(0, 0, crop.width, crop.height);
        cx.drawImage(c, pc.bbox.minX - pad, pc.bbox.minY - pad, bw, bh, 0, 0, crop.width, crop.height);
        dataUrl = crop.toDataURL("image/png");
      } else {
        dataUrl = c.toDataURL("image/png");
      }
      api("/api/handwriting/save", {
        method: "POST",
        body: JSON.stringify({ character: ch, image_data: dataUrl })
      }).then(function () {
        // Bust profile cache so next recognition uses the new sample
        if (window.RxRecognizer) {
          if (RxRecognizer.invalidateProfile) RxRecognizer.invalidateProfile();
          if (RxRecognizer.loadProfileTemplates) RxRecognizer.loadProfileTemplates();
        }
        setRecognizeStatus("Learned «" + ch + "» from your handwriting", "ready");
      }).catch(function () {});
    } catch (e) {
      console.warn("[RxSuite] learn failed", e);
    }
  }

  function fieldAtPoint(x, y) {
    // Hit-test against the on-screen field boxes, in the same coordinate
    // space as inkPos() (canvas pixels == img.clientWidth-scaled pixels).
    var img = $("#templateImg");
    if (!img || !img.naturalWidth || !state.fieldRects) return null;
    var scale = img.clientWidth / img.naturalWidth;
    for (var i = state.fieldRects.length - 1; i >= 0; i--) {
      var fr = state.fieldRects[i];
      var rx = fr.rect[0] * scale, ry = fr.rect[1] * scale;
      var rw = fr.rect[2] * scale, rh = fr.rect[3] * scale;
      if (x >= rx && x <= rx + rw && y >= ry && y <= ry + rh) return fr.field;
    }
    return null;
  }

  function bindInk() {
    var canvas = $("#inkCanvas");
    if (!canvas) return;
    ink.ctx = canvas.getContext("2d");

    on(canvas, "pointerdown", function (e) {
      if (!state.activeField) return;
      if (ink.mode !== "write" && ink.mode !== "erase") return;

      // The ink canvas sits on top of every field box while capturing, so a
      // tap meant to switch to a different box would otherwise be eaten as
      // a stray stroke in the currently active field. If this tap actually
      // landed inside a *different* field's box, switch to it instead of
      // drawing — the doctor just writes with the next stroke.
      var p0 = inkPos(e);
      var hitField = fieldAtPoint(p0.x, p0.y);
      if (hitField && hitField !== state.activeField) {
        e.preventDefault();
        clearTimeout(ink.recognizeTimer);
        clearInk(true); // discard any not-yet-recognized stroke of the old field
        openFieldEditor(hitField);
        return;
      }

      e.preventDefault();
      try { canvas.setPointerCapture(e.pointerId); } catch (err) {}
      clearTimeout(ink.recognizeTimer);

      var p = inkPos(e);
      var now = Date.now();
      ink._downTime = now;
      ink._downPos = p;

      if (!ink.strokes.length && maybeRollbackPending(p.x, p.y)) {
        // Restored previous letter; new stroke continues it
      } else if (ink.strokes.length && isNewLetterStart(ink.strokes, p.x, p.y, now)) {
        commitCurrentGroup("spatial");
        // Intentional next letter — do not allow rollback of that commit
        // onto this new position (pending will be set when job finishes)
      }

      ink.drawing = true;
      ink.last = p;
      if (ink.mode === "erase") {
        ink.ctx.globalCompositeOperation = "destination-out";
        ink.ctx.strokeStyle = "rgba(0,0,0,1)";
        ink.ctx.fillStyle = "rgba(0,0,0,1)";
        ink.ctx.lineWidth = 28;
        ink.ctx.lineCap = "round";
        ink.ctx.lineJoin = "round";
        ink.ctx.beginPath();
        ink.ctx.arc(p.x, p.y, 14, 0, Math.PI * 2);
        ink.ctx.fill();
        ink.cur = null;
        ink._eraseMoved = false;
        setRecognizeStatus("Eraser — stroke ink, or tap to delete last character", "");
      } else {
        ink.ctx.globalCompositeOperation = "source-over";
        ink.hasStroke = true;
        ink.ctx.strokeStyle = "#1a1a1a";
        ink.ctx.fillStyle = "#1a1a1a";
        ink.ctx.lineWidth = 2.6;
        ink.ctx.lineCap = "round";
        ink.ctx.lineJoin = "round";
        ink.ctx.beginPath();
        ink.ctx.arc(p.x, p.y, 1.4, 0, Math.PI * 2);
        ink.ctx.fill();
        ink.cur = [{ x: p.x, y: p.y }];
        setRecognizeStatus("Writing…", "");
      }
      var bar = $("#candidateBar");
      if (bar) bar.classList.add("hidden");
    });

    on(canvas, "pointermove", function (e) {
      if (!ink.drawing) return;
      e.preventDefault();
      var p = inkPos(e);
      if (ink.mode === "erase") {
        ink.ctx.globalCompositeOperation = "destination-out";
        ink.ctx.lineWidth = 28;
        ink.ctx.lineCap = "round";
        ink.ctx.lineJoin = "round";
        ink.ctx.strokeStyle = "rgba(0,0,0,1)";
        ink._eraseMoved = true;
      }
      ink.ctx.beginPath();
      ink.ctx.moveTo(ink.last.x, ink.last.y);
      ink.ctx.lineTo(p.x, p.y);
      ink.ctx.stroke();
      ink.last = p;
      if (ink.cur) ink.cur.push({ x: p.x, y: p.y });
    });

    function insertSpaceAtCursor() {
      if (!state.activeField) return;
      var prev = state.fields[state.activeField] || "";
      state.fields[state.activeField] = prev + " ";
      setWriteInputValue(state.fields[state.activeField]);
      renderFields();
      setRecognizeStatus("Space (double-tap)", "ready");
    }

    function endStroke() {
      if (!ink.drawing) return;
      ink.drawing = false;
      // Detect tap / double-tap (for space) before treating as ink stroke
      var upT = Date.now();
      var dur = upT - (ink._downTime || 0);
      var moved = 0;
      if (ink._downPos && ink.last) {
        moved = Math.hypot(ink.last.x - ink._downPos.x, ink.last.y - ink._downPos.y);
      }
      if (ink.mode === "write" && dur <= TAP_MAX_DURATION_MS && moved <= TAP_MAX_MOVE_PX &&
          (!ink.cur || ink.cur.length <= 3)) {
        ink.cur = null;
        // Remove accidental micro-stroke mark
        var wasDouble = ink._lastTap &&
          (upT - ink._lastTap.t) <= DOUBLE_TAP_WINDOW_MS &&
          Math.hypot((ink._downPos.x - ink._lastTap.x), (ink._downPos.y - ink._lastTap.y)) <= 36;
        if (wasDouble) {
          ink._lastTap = null;
          insertSpaceAtCursor();
          return;
        }
        ink._lastTap = { t: upT, x: ink._downPos.x, y: ink._downPos.y };
        return;
      }
      if (ink.mode === "erase") {
        if (ink.ctx) ink.ctx.globalCompositeOperation = "source-over";
        ink.cur = null;
        // Tap without drag → delete last character in the active field
        if (!ink._eraseMoved) deleteLastCharacter();
        try {
          var c = $("#inkCanvas");
          var id = ink.ctx.getImageData(0, 0, c.width, c.height);
          var has = false;
          for (var i = 3; i < id.data.length; i += 16) {
            if (id.data[i] > 20) { has = true; break; }
          }
          ink.hasStroke = has;
          if (!has) { ink.strokes = []; ink.strokeCountInGroup = 0; }
        } catch (err) {}
        return;
      }
      if (ink.cur && ink.cur.length) {
        ink.strokes.push(ink.cur);
        ink.strokeCountInGroup = ink.strokes.length;
      }
      ink.cur = null;
      ink.lastStrokeEndAt = Date.now();
      if (progressiveCommitCompletedClusters()) {
        scheduleRecognize();
        return;
      }
      scheduleRecognize();
    }
    on(canvas, "pointerup", endStroke);
    on(canvas, "pointercancel", endStroke);

    on($("#btnStartRecognize"), "click", function () {
      if (!state.activeField) { toast("Tap a field first", "error"); return; }
      if (!ink.hasStroke) { toast("Write with the pen first", "error"); return; }
      setRecognizeStatus("Recognizing now…", "busy");
      triggerRecognize();
    });
    on($("#writeClear"), "click", function () {
      clearTimeout(ink.recognizeTimer);
      // Cancel all queued/in-flight jobs
      ink.queue.forEach(function (j) { ink.cancelled[j.id] = true; });
      if (ink.pending) cancelJob(ink.pending.jobId);
      ink.queue = [];
      ink.pendingJobs = 0;
      ink.pending = null;
      clearInk(true);
      setRecognizeStatus("Ink cleared", "");
      var bar = $("#candidateBar");
      if (bar) bar.classList.add("hidden");
    });

    on($("#btnWrite"), "click", function () {
      ink.mode = "write";
      if (ink.ctx) ink.ctx.globalCompositeOperation = "source-over";
      if ($("#modeChip")) {
        $("#modeChip").textContent = "✏️ Write";
        $("#modeChip").classList.remove("erase");
      }
      if ($("#btnWrite")) $("#btnWrite").classList.add("active");
      if ($("#btnErase")) $("#btnErase").classList.remove("active");
      updateInkCapture();
      setRecognizeStatus("Write mode", "");
    });
    on($("#btnErase"), "click", function () {
      ink.mode = "erase";
      clearTimeout(ink.recognizeTimer);
      if (ink.ctx) ink.ctx.globalCompositeOperation = "source-over";
      if ($("#modeChip")) {
        $("#modeChip").textContent = "🧹 Eraser";
        $("#modeChip").classList.add("erase");
      }
      if ($("#btnErase")) $("#btnErase").classList.add("active");
      if ($("#btnWrite")) $("#btnWrite").classList.remove("active");
      updateInkCapture();
      setRecognizeStatus("Eraser on — stroke over ink", "");
    });

    // resize → fitStage in bindZoomAndFont
  }

  // Override openFieldEditor to enable ink capture
  var _openFieldEditorOrig = null;

  function boot() {
    bindTabs();
    bindSidePanel();
    bindRxActions();
    bindGlobalShortcuts();
    bindPharmacy();
    bindDiseases();
    bindHistory();
    bindEditor();
    bindInk();
    bindZoomAndFont();
    bindSettings();
    runAutoBackup();
    setInterval(runAutoBackup, 60 * 60 * 1000);
    bindHwTrain();
    if (typeof bindHandwriting === "function") {
      try { bindHandwriting(); } catch (e) { console.warn(e); }
    }
    bindModals();
    loadConfig();
    if (window.RxRecognizer) {
      try { window.RxRecognizer.preload(); } catch (e) { console.warn(e); }
    }
    setInterval(function () {
      api("/api/health")
        .then(function () { $("#statusDot").classList.remove("offline"); })
        .catch(function () { $("#statusDot").classList.add("offline"); });
    }, 15000);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();

  // ─── Handwriting training tab (personal samples for recognition) ───
  var hwTrain = { char: null, drawing: false, last: null, ctx: null, dirty: false };

  function buildCharGrids() {
    function fill(id, chars) {
      var root = $(id);
      if (!root) return;
      root.innerHTML = "";
      chars.split("").forEach(function (ch) {
        var b = document.createElement("button");
        b.type = "button"; b.textContent = ch;
        on(b, "click", function () { selectTrainChar(ch); });
        root.appendChild(b);
      });
    }
    fill("#gridUpper", "ABCDEFGHIJKLMNOPQRSTUVWXYZ");
    fill("#gridLower", "abcdefghijklmnopqrstuvwxyz");
    fill("#gridDigits", "0123456789");
    // Dosage/quantity punctuation allowed alongside digits in "digits" mode
    // (see RxRecognizer's DIGIT_SYMBOLS) — needs its own trainable samples
    // here, same as any digit, or the recognizer has nothing to match
    // against even though it's now allowed to.
    fill("#gridSymbols", "،,:;؛-");
  }

  function selectTrainChar(ch) {
    hwTrain.char = ch;
    var label = $("#selectedCharLabel");
    if (label) label.textContent = ch;
    var btn = $("#hwTrainSave");
    if (btn) btn.disabled = !ch;
    document.querySelectorAll(".char-grid button").forEach(function (b) {
      b.classList.toggle("selected", b.textContent === ch);
    });
    clearHwTrain();
    refreshSamplesBrowser();
  }

  function clearHwTrain() {
    var c = $("#hwTrainCanvas");
    if (!c) return;
    hwTrain.ctx = c.getContext("2d");
    hwTrain.ctx.fillStyle = "#ffffff";
    hwTrain.ctx.fillRect(0, 0, c.width, c.height);
    hwTrain.dirty = false;
  }

  function bindHwTrain() {
    buildCharGrids();
    var c = $("#hwTrainCanvas");
    if (!c) return;
    hwTrain.ctx = c.getContext("2d");
    clearHwTrain();

    function pos(e) {
      var r = c.getBoundingClientRect();
      var sx = c.width / Math.max(1, r.width);
      var sy = c.height / Math.max(1, r.height);
      var src = e.touches ? e.touches[0] : e;
      return { x: (src.clientX - r.left) * sx, y: (src.clientY - r.top) * sy };
    }
    on(c, "pointerdown", function (e) {
      if (!hwTrain.char) { toast("Select a character first", "error"); return; }
      e.preventDefault();
      try { c.setPointerCapture(e.pointerId); } catch (err) {}
      var p = pos(e);
      hwTrain.drawing = true; hwTrain.last = p; hwTrain.dirty = true;
      hwTrain.ctx.strokeStyle = "#111"; hwTrain.ctx.lineWidth = 3;
      hwTrain.ctx.lineCap = "round"; hwTrain.ctx.lineJoin = "round";
    });
    on(c, "pointermove", function (e) {
      if (!hwTrain.drawing) return;
      e.preventDefault();
      var p = pos(e);
      hwTrain.ctx.beginPath();
      hwTrain.ctx.moveTo(hwTrain.last.x, hwTrain.last.y);
      hwTrain.ctx.lineTo(p.x, p.y);
      hwTrain.ctx.stroke();
      hwTrain.last = p;
    });
    on(c, "pointerup", function () { hwTrain.drawing = false; });
    on(c, "pointercancel", function () { hwTrain.drawing = false; });
    on($("#hwTrainClear"), "click", clearHwTrain);
    on($("#hwTrainSave"), "click", function () {
      if (!hwTrain.char || !hwTrain.dirty) { toast("Sample is empty", "error"); return; }
      var dataUrl = c.toDataURL("image/png");
      api("/api/handwriting/save", {
        method: "POST",
        body: JSON.stringify({ character: hwTrain.char, image_data: dataUrl }),
      }).then(function (res) {
        if (res.ok) {
          toast("Sample «" + hwTrain.char + "» saved", "success");
          clearHwTrain();
          refreshSamplesBrowser();
          // invalidate profile cache
          if (window.RxRecognizer) {
            // force reload next recognize
            try { window.RxRecognizer.loadProfileTemplates(); } catch (e) {}
          }
        } else toast(res.error || "Error", "error");
      }).catch(function (e) { toast(e.message, "error"); });
    });
    refreshSamplesBrowser();
  }

  function refreshSamplesBrowser() {
    var root = $("#samplesBrowser");
    if (!root) return;
    api("/api/handwriting/samples").then(function (data) {
      var samples = (data && data.samples) || [];
      root.innerHTML = "";
      var counts = {};
      samples.forEach(function (s) {
        counts[s.character] = (counts[s.character] || 0) + 1;
        var row = document.createElement("div");
        row.className = "sample-row";
        var ch = document.createElement("span");
        ch.className = "s-ch"; ch.textContent = s.character;
        var img = document.createElement("img");
        img.src = s.image_url || ("/api/handwriting/sample_image/" + s.id);
        img.alt = s.character;
        var del = document.createElement("button");
        del.type = "button"; del.className = "del-field"; del.textContent = "×";
        on(del, "click", function () {
          api("/api/handwriting/delete/" + s.id, { method: "POST", body: "{}" }).then(function () {
            refreshSamplesBrowser();
          });
        });
        row.appendChild(ch); row.appendChild(img); row.appendChild(del);
        root.appendChild(row);
      });
      var countLabel = $("#sampleCountLabel");
      if (countLabel && hwTrain.char) {
        countLabel.textContent = (counts[hwTrain.char] || 0) + " / 20";
      }
      document.querySelectorAll(".char-grid button").forEach(function (b) {
        b.classList.toggle("has-samples", !!counts[b.textContent]);
      });
    }).catch(function () {});
  }


})();