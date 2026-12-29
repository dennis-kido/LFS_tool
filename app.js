(function () {
  "use strict";

  var dropzone = document.getElementById("dropzone");
  var fileInput = document.getElementById("file-input");
  var fileName = document.getElementById("file-name");
  var status = document.getElementById("status");
  var results = document.getElementById("results");
  var detectedFormat = document.getElementById("detected-format");
  var objectCount = document.getElementById("object-count");
  var objectList = document.getElementById("object-list");
  var objectEmpty = document.getElementById("object-empty");
  var downloadObjects = document.getElementById("download-objects");
  var nextStep = document.getElementById("next-step");
  var useDeleter = document.getElementById("use-deleter");
  var handoffStatus = document.getElementById("handoff-status");

  var current = null;
  var latestRead = 0;

  function showStatus(message, kind) {
    status.hidden = false;
    status.className = "panel status " + (kind || "");
    status.textContent = message;
  }

  function hideResults() {
    results.hidden = true;
    current = null;
    handoffStatus.hidden = true;
    detectedFormat.textContent = "";
    objectCount.textContent = "";
    objectList.textContent = "";
    objectEmpty.hidden = true;
  }

  function downloadText(filename, text) {
    var blob = new Blob([text], { type: "text/plain;charset=utf-8" });
    var url = URL.createObjectURL(blob);
    var link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  function renderResult(result) {
    current = result;
    detectedFormat.textContent = result.detectedFormat.toUpperCase();
    objectCount.textContent = String(result.objectCount);
    objectList.textContent = "";
    result.objects.forEach(function (oid) {
      var item = document.createElement("li");
      item.textContent = oid;
      objectList.appendChild(item);
    });
    objectEmpty.hidden = result.objectCount !== 0;
    objectList.hidden = result.objectCount === 0;
    nextStep.hidden = result.objectCount === 0;
    results.hidden = false;

    if (result.empty) {
      showStatus("This file is empty. No Git LFS objects were found.", "ok");
    } else if (result.objectCount === 0) {
      showStatus("No Git LFS objects were found in this file.", "ok");
    } else {
      showStatus(
        "Found " +
          result.objectCount +
          " unique Git LFS object" +
          (result.objectCount === 1 ? "" : "s") +
          ".",
        "ok"
      );
    }
  }

  function readFile(file) {
    latestRead += 1;
    var readId = latestRead;
    fileName.hidden = false;
    fileName.textContent = file.name + " (" + file.size + " bytes)";
    hideResults();
    showStatus("Reading " + file.name + "…", "");

    if (typeof file.arrayBuffer !== "function") {
      showStatus("This file could not be read.", "error");
      return;
    }

    file
      .arrayBuffer()
      .then(function (buffer) {
        if (readId !== latestRead) return;
        try {
          var result = window.LfsTool.processCustomerBytes(file.name, new Uint8Array(buffer));
          renderResult(result);
        } catch (err) {
          hideResults();
          if (err && err.unsupported) {
            showStatus(err.message, "error");
            return;
          }
          showStatus(
            "This file could not be processed: " + (err && err.message ? err.message : "unreadable input") + ".",
            "error"
          );
        }
      })
      .catch(function () {
        if (readId !== latestRead) return;
        hideResults();
        showStatus("This file could not be read. Try another CSV, JSON, or TXT document.", "error");
      });
  }

  function onFiles(files) {
    if (!files || !files.length) {
      showStatus("No file was selected.", "error");
      return;
    }
    readFile(files[0]);
  }

  fileInput.addEventListener("change", function () {
    onFiles(fileInput.files);
    // Let the same file be chosen again after another file was dropped.
    fileInput.value = "";
  });

  dropzone.addEventListener("click", function (event) {
    if (event.target.closest(".file-label") || event.target === fileInput) return;
    fileInput.click();
  });

  dropzone.addEventListener("keydown", function (event) {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      fileInput.click();
    }
  });

  ["dragenter", "dragover"].forEach(function (name) {
    dropzone.addEventListener(name, function (event) {
      event.preventDefault();
      dropzone.classList.add("dragover");
    });
  });

  ["dragleave", "drop"].forEach(function (name) {
    dropzone.addEventListener(name, function (event) {
      event.preventDefault();
      dropzone.classList.remove("dragover");
    });
  });

  dropzone.addEventListener("drop", function (event) {
    onFiles(event.dataTransfer && event.dataTransfer.files);
  });

  downloadObjects.addEventListener("click", function () {
    if (!current) return;
    downloadText(current.stem + ".lfs-objects.txt", current.objectsText);
  });

  function showHandoff(message, kind) {
    handoffStatus.hidden = false;
    handoffStatus.className = "handoff-status " + kind;
    handoffStatus.textContent = message;
  }

  // The extension only accepts this while handling the user's click, so it is sent synchronously.
  useDeleter.addEventListener("click", function () {
    if (!current || !current.objectCount) return;
    if (!document.documentElement.hasAttribute("data-lfs-deleter")) {
      showHandoff("The LFS Object Deleter extension was not found in this browser. ", "error");
      var link = document.createElement("a");
      link.href = "guide.html#install";
      link.textContent = "See how to install it";
      handoffStatus.appendChild(link);
      handoffStatus.appendChild(document.createTextNode(", then reload this page."));
      return;
    }
    showHandoff("Opening the LFS Object Deleter…", "");
    document.dispatchEvent(new CustomEvent("lfs-deleter:handoff", { detail: current.objectsText }));
  });

  document.addEventListener("lfs-deleter:result", function (event) {
    var result;
    try {
      result = JSON.parse(event.detail);
    } catch (err) {
      return;
    }
    if (!result) return;
    if (result.ok) showHandoff("The IDs are filled in on the LFS Object Deleter tab.", "ok");
    else showHandoff(String(result.error || "The IDs could not be sent."), "error");
  });

  // Purge all. This page only collects the request; the extension asks for the final confirmation.
  var purgeDialog = document.getElementById("purge-dialog");
  var purgeLink = document.getElementById("purge-link");
  var purgeRepo = document.getElementById("purge-repo");
  var purgeStatus = document.getElementById("purge-status");
  var purgeDone = document.getElementById("purge-done");
  var purgeContinue = document.getElementById("purge-continue");
  var purgeChecks = Array.prototype.slice.call(purgeDialog.querySelectorAll('input[type="checkbox"]'));
  var purgeTarget = "";
  var purgeTimer = null;
  var checkedFor = "";

  function showPurgeStatus(message, kind, linkText) {
    purgeStatus.hidden = false;
    purgeStatus.className = "handoff-status " + kind;
    purgeStatus.textContent = message;
    if (!linkText) return;
    var link = document.createElement("a");
    link.href = "guide.html#install";
    link.textContent = linkText;
    purgeStatus.appendChild(link);
    purgeStatus.appendChild(document.createTextNode(", then reload this page."));
  }

  function extensionReady() {
    var root = document.documentElement;
    if (!root.hasAttribute("data-lfs-deleter")) {
      showPurgeStatus("The LFS Object Deleter extension was not found in this browser. ", "error", "See how to install it");
      return false;
    }
    if (!root.hasAttribute("data-lfs-deleter-purge")) {
      showPurgeStatus("Your LFS Object Deleter extension is out of date. Purge all needs version 1.8.0 or later. ", "error", "See how to update it");
      return false;
    }
    return true;
  }

  function tickedChecks() {
    return purgeChecks.filter(function (box) { return box.checked; }).length;
  }

  function validatePurge() {
    var parsed = window.LfsCore ? window.LfsCore.parseRepoLink(purgeLink.value) : { ok: false, error: "This page did not load fully. Reload it and try again." };
    purgeRepo.className = "purge-repo";
    if (parsed.ok) {
      var name = document.createElement("strong");
      name.textContent = parsed.org + "/" + parsed.repo;
      purgeRepo.textContent = "Repository: ";
      purgeRepo.appendChild(name);
    } else if (purgeLink.value.trim() || !window.LfsCore) {
      purgeRepo.className = "purge-repo bad";
      purgeRepo.textContent = parsed.error;
    } else {
      purgeRepo.textContent = "Paste a GitHub or stafftools link, or type org/repo.";
    }
    purgeContinue.disabled = !!purgeTimer || !parsed.ok || tickedChecks() !== purgeChecks.length;
    return parsed;
  }

  document.getElementById("open-purge").addEventListener("click", function () {
    purgeLink.value = "";
    checkedFor = "";
    purgeChecks.forEach(function (box) { box.checked = false; });
    purgeStatus.hidden = true;
    purgeDone.hidden = true;
    validatePurge();
    extensionReady();
    purgeDialog.showModal();
    purgeLink.focus();
  });

  function targetName(parsed) {
    return parsed.ok ? parsed.org + "/" + parsed.repo : "";
  }

  purgeLink.addEventListener("input", function () {
    // Checks given for one repository do not carry over to another.
    if (checkedFor && targetName(validatePurge()) !== checkedFor) {
      purgeChecks.forEach(function (box) { box.checked = false; });
      checkedFor = "";
    }
    validatePurge();
  });
  purgeChecks.forEach(function (box) {
    box.addEventListener("change", function () { checkedFor = targetName(validatePurge()); });
  });
  document.getElementById("purge-cancel").addEventListener("click", function () { purgeDialog.close(); });

  purgeContinue.addEventListener("click", function () {
    var parsed = validatePurge();
    if (purgeContinue.disabled || !extensionReady()) return;
    purgeTarget = parsed.org + "/" + parsed.repo;
    showPurgeStatus("Opening the LFS Object Deleter…", "");
    purgeTimer = setTimeout(function () {
      purgeTimer = null;
      showPurgeStatus("The extension did not respond. Reload this page and try again.", "error");
      validatePurge();
    }, 8000);
    purgeContinue.disabled = true;
    document.dispatchEvent(new CustomEvent("lfs-deleter:purge", {
      detail: JSON.stringify({ link: purgeLink.value.trim(), acknowledged: tickedChecks() })
    }));
  });

  document.addEventListener("lfs-deleter:purge-result", function (event) {
    var result;
    try {
      result = JSON.parse(event.detail);
    } catch (err) {
      return;
    }
    if (!result) return;
    clearTimeout(purgeTimer);
    purgeTimer = null;
    validatePurge();
    if (result.ok) {
      purgeDialog.close();
      purgeDone.hidden = false;
      purgeDone.textContent = "The purge request for " + purgeTarget + " is waiting in the LFS Object Deleter tab. Nothing is purged until you confirm there.";
    } else {
      showPurgeStatus(String(result.error || "The purge request could not be sent."), "error");
    }
  });
})();
