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

  var repoLink = document.getElementById("repo-link");
  var repoInfo = document.getElementById("repo-info");
  var listObjects = document.getElementById("list-objects");
  var totalStorage = document.getElementById("total-storage");
  var inventoryStatus = document.getElementById("inventory-status");
  var inventoryResult = document.getElementById("inventory-result");
  var inventoryRepo = document.getElementById("inventory-repo");
  var inventoryCount = document.getElementById("inventory-count");
  var inventorySizeWrap = document.getElementById("inventory-size-wrap");
  var inventorySize = document.getElementById("inventory-size");
  var inventoryNote = document.getElementById("inventory-note");
  var downloadInventory = document.getElementById("download-inventory");
  var inventory = null;
  var inventoryBusy = false;

  function showInventoryStatus(message, kind) {
    inventoryStatus.hidden = false;
    inventoryStatus.className = "handoff-status " + (kind || "");
    inventoryStatus.textContent = message;
  }

  function showInventoryMissing(outdated) {
    inventoryStatus.hidden = false;
    inventoryStatus.className = "handoff-status error";
    inventoryStatus.textContent = outdated
      ? "Your LFS Object Deleter extension is out of date. These repository actions need version 1.11.0 or later. "
      : "Install or update the LFS Object Deleter extension in this Chrome profile to continue. ";
    var link = document.createElement("a");
    link.href = "guide.html#install";
    link.textContent = outdated ? "See how to update it" : "See how to install or update it";
    inventoryStatus.appendChild(link);
    inventoryStatus.appendChild(document.createTextNode(". If it is already installed, reload this page."));
  }

  function parsedRepo() {
    return window.LfsCore
      ? window.LfsCore.parseRepoLink(repoLink.value)
      : { ok: false, error: "This page did not load fully. Reload it and try again." };
  }

  function validateRepo() {
    var parsed = parsedRepo();
    repoInfo.className = "repo-info";
    if (parsed.ok) {
      var name = document.createElement("strong");
      name.textContent = parsed.org + "/" + parsed.repo;
      repoInfo.textContent = "Repository: ";
      repoInfo.appendChild(name);
    } else {
      var typed = !!repoLink.value.trim();
      repoInfo.className = typed ? "repo-info bad" : "repo-info";
      repoInfo.textContent = typed ? parsed.error : "Paste a GitHub or stafftools link, or type org/repo.";
    }
    listObjects.disabled = inventoryBusy || !parsed.ok;
    totalStorage.disabled = inventoryBusy || !parsed.ok;
    return parsed;
  }

  function extensionReady() {
    var root = document.documentElement;
    if (!root.hasAttribute("data-lfs-deleter")) {
      showInventoryMissing(false);
      return false;
    }
    if (!root.hasAttribute("data-lfs-deleter-inventory")) {
      showInventoryMissing(true);
      return false;
    }
    return true;
  }

  function startInventory(kind) {
    var parsed = validateRepo();
    if (!parsed.ok || inventoryBusy) return;
    if (!extensionReady()) return;
    inventoryBusy = true;
    inventory = null;
    inventoryResult.hidden = true;
    downloadInventory.hidden = true;
    validateRepo();
    showInventoryStatus(kind === "size" ? "Reading the repository list to add up object sizes…" : "Reading the repository list…", "");
    document.dispatchEvent(new CustomEvent(kind === "size" ? "lfs-deleter:inventory-size" : "lfs-deleter:inventory", {
      detail: JSON.stringify({ link: repoLink.value }),
    }));
  }

  repoLink.addEventListener("input", validateRepo);
  listObjects.addEventListener("click", function () { startInventory("ids"); });
  totalStorage.addEventListener("click", function () { startInventory("size"); });

  document.addEventListener("lfs-deleter:inventory-progress", function (event) {
    var progress;
    try { progress = JSON.parse(event.detail); } catch (err) { return; }
    if (!progress || !inventoryBusy) return;
    showInventoryStatus(progress.message || ("Reading page " + progress.page + "…"), "");
  });

  document.addEventListener("lfs-deleter:inventory-result", function (event) {
    var result;
    try { result = JSON.parse(event.detail); } catch (err) { return; }
    inventoryBusy = false;
    validateRepo();
    if (!result) return;
    if (!result.ok) {
      inventoryResult.hidden = true;
      showInventoryStatus(String(result.error || "The repository list could not be read."), "error");
      return;
    }
    inventory = result;
    inventoryRepo.textContent = result.org + "/" + result.repo;
    inventoryCount.textContent = String(result.count);
    inventorySizeWrap.hidden = result.kind !== "size";
    if (result.kind === "size") {
      inventorySize.textContent = result.bytes + " bytes (" + result.sizeLabel + ")";
    }
    var pages = result.pages === 1 ? "1 page" : result.pages + " pages";
    var archived = result.archived
      ? " " + result.archived + " archived object" + (result.archived === 1 ? "" : "s") + " in the list " + (result.archived === 1 ? "is" : "are") + " included."
      : "";
    if (result.kind === "size") {
      inventoryNote.textContent = result.exact
        ? "Read " + pages + ". The total uses exact byte sizes from the list." + archived
        : "Read " + pages + ". The total is calculated from the sizes shown on the list (KB, MB, GB, and so on), using 1024-byte units." + archived;
      downloadInventory.hidden = true;
      showInventoryStatus(
        "Finished. " + result.count + " LFS object" + (result.count === 1 ? "" : "s") + " use " + result.bytes + " bytes (" + result.sizeLabel + ").",
        "ok"
      );
    } else {
      inventoryNote.textContent = "Read " + pages + ". The TXT file has one bare object ID per line." + archived;
      downloadInventory.hidden = false;
      showInventoryStatus(
        "Finished. Found " + result.count + " unique LFS object" + (result.count === 1 ? "" : "s") + ". The TXT file is ready to download.",
        "ok"
      );
      if (result.count) downloadText(result.org + "-" + result.repo + ".lfs-objects.txt", result.text);
    }
    inventoryResult.hidden = false;
  });

  downloadInventory.addEventListener("click", function () {
    if (!inventory || inventory.kind !== "ids") return;
    downloadText(inventory.org + "-" + inventory.repo + ".lfs-objects.txt", inventory.text);
  });

  validateRepo();
})();
