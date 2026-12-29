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

  function showMissing(target) {
    target.hidden = false;
    target.className = "handoff-status error";
    target.textContent = "Install or update the LFS Object Deleter extension in this Chrome profile to continue. ";
    var link = document.createElement("a");
    link.href = "guide.html#install";
    link.textContent = "See how to install or update it";
    target.appendChild(link);
    target.appendChild(document.createTextNode(". If it is already installed, reload this page."));
  }

  // The extension only accepts this while handling the user's click, so it is sent synchronously.
  useDeleter.addEventListener("click", function () {
    if (!current || !current.objectCount) return;
    if (!document.documentElement.hasAttribute("data-lfs-deleter")) {
      showMissing(handoffStatus);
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

  // The purge prompt itself is an extension window. This page only asks for it to open.
  var purgeStatus = document.getElementById("purge-status");
  var purgeTimer = null;

  function showPurge(message, kind) {
    purgeStatus.hidden = false;
    purgeStatus.className = "handoff-status " + kind;
    purgeStatus.textContent = message;
  }

  document.getElementById("open-purge").addEventListener("click", function () {
    clearTimeout(purgeTimer);
    if (document.documentElement.getAttribute("data-lfs-deleter-purge") !== "window") {
      showMissing(purgeStatus);
      return;
    }
    showPurge("Opening the purge window…", "");
    purgeTimer = setTimeout(function () {
      showPurge("The extension did not respond. Reload this page and try again.", "error");
    }, 8000);
    document.dispatchEvent(new CustomEvent("lfs-deleter:open-purge", { detail: "open" }));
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
    if (result.ok) showPurge("The purge window is open.", "ok");
    else showPurge(String(result.error || "The purge window could not be opened."), "error");
  });
})();
