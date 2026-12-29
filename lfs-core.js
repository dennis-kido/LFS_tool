/**
 * Browser/Node port of the LFS_tool Python CLI.
 * Detection, conversion, and extraction follow lfs_tool/*.py.
 */
(function (root) {
  "use strict";

  var OID_RE = /(?:sha256:)?(?<![0-9A-Fa-f])([0-9A-Fa-f]{64})(?![0-9A-Fa-f])/gi;

  function pyIsSpace(ch) {
    var c = ch.charCodeAt(0);
    return (
      c === 0x20 ||
      c === 0x09 ||
      c === 0x0a ||
      c === 0x0d ||
      c === 0x0b ||
      c === 0x0c ||
      c === 0x85 ||
      c === 0xa0 ||
      c === 0x1680 ||
      (c >= 0x2000 && c <= 0x200a) ||
      c === 0x2028 ||
      c === 0x2029 ||
      c === 0x202f ||
      c === 0x205f ||
      c === 0x3000
    );
  }

  function pyStrip(text) {
    var start = 0;
    var end = text.length;
    while (start < end && pyIsSpace(text.charAt(start))) start += 1;
    while (end > start && pyIsSpace(text.charAt(end - 1))) end -= 1;
    return text.slice(start, end);
  }

  function lstripBom(text) {
    var i = 0;
    while (i < text.length && text.charAt(i) === "\ufeff") i += 1;
    return text.slice(i);
  }

  function pySplitlines(text) {
    var lines = [];
    var start = 0;
    var i = 0;
    while (i < text.length) {
      var c = text.charCodeAt(i);
      var isBreak =
        c === 0x0a ||
        c === 0x0d ||
        c === 0x0b ||
        c === 0x0c ||
        c === 0x1c ||
        c === 0x1d ||
        c === 0x1e ||
        c === 0x85 ||
        c === 0x2028 ||
        c === 0x2029;
      if (!isBreak) {
        i += 1;
        continue;
      }
      lines.push(text.slice(start, i));
      if (c === 0x0d && i + 1 < text.length && text.charCodeAt(i + 1) === 0x0a) {
        i += 2;
      } else {
        i += 1;
      }
      start = i;
    }
    if (start < text.length) lines.push(text.slice(start));
    return lines;
  }

  // .ndjson and .jsonl are accepted as JSON variants.
  var SUPPORTED_SUFFIXES = [".csv", ".json", ".ndjson", ".jsonl", ".txt"];
  var UNSUPPORTED_MESSAGE = "Unsupported file. Please upload a CSV, JSON, or TXT file.";

  // Leading bytes of common binary formats, one character per byte.
  var BINARY_SIGNATURES = [
    "%PDF-",
    "\x89PNG\r\n\x1a\n",
    "\xff\xd8\xff", // JPEG
    "GIF87a",
    "GIF89a",
    "II*\x00", // TIFF
    "MM\x00*",
    "PK\x03\x04", // ZIP, DOCX, XLSX, PPTX, ODF
    "PK\x05\x06",
    "PK\x07\x08",
    "\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1", // DOC, XLS, PPT
    "\x1f\x8b\x08", // gzip
    "7z\xbc\xaf\x27\x1c",
    "Rar!\x1a\x07",
    "\xfd7zXZ\x00",
    "\x28\xb5\x2f\xfd", // zstd
    "\x7fELF",
    "\x1a\x45\xdf\xa3", // Matroska / WebM
    "SQLite format 3\x00",
    "!<arch>\n",
  ];

  var CONTROL_RE = /[\x01-\x08\x0e-\x1a\x1c-\x1f\x7f]/g;
  var PDF_START_RE = /^%PDF-[0-9]\.[0-9]/;
  var PDF_RE = /%PDF-[0-9]\.[0-9]/;
  var DOCUMENT_RE = /^(?:\{\\rtf|%!PS-)/;
  var MARKUP_RE = /^(?:<\?xml[ \t\r\n]|<!doctype[ \t\r\n]+(?:html|svg)|<(?:html|svg)(?:[ \t\r\n>/]|$))/;
  var LEADING = " \t\r\n\x0b\x0c\ufeff";

  function unsupportedError() {
    var err = new Error(UNSUPPORTED_MESSAGE);
    err.name = "UnsupportedFileError";
    err.unsupported = true;
    return err;
  }

  function asciiLower(text) {
    return text.replace(/[A-Z]/g, function (ch) {
      return ch.toLowerCase();
    });
  }

  function suffixOf(filename) {
    var base = String(filename || "").split(/[/\\]/).pop();
    var dot = base.lastIndexOf(".");
    if (dot <= 0) return "";
    return asciiLower(base.slice(dot));
  }

  function checkExtension(filename) {
    var suffix = suffixOf(filename);
    if (SUPPORTED_SUFFIXES.indexOf(suffix) === -1) throw unsupportedError();
    return suffix;
  }

  function startsWithBytes(view, signature) {
    if (view.length < signature.length) return false;
    for (var i = 0; i < signature.length; i += 1) {
      if (view[i] !== signature.charCodeAt(i)) return false;
    }
    return true;
  }

  function decodeUtf16(view, littleEndian) {
    try {
      return new TextDecoder(littleEndian ? "utf-16le" : "utf-16be", {
        fatal: true,
        ignoreBOM: true,
      }).decode(view);
    } catch (err) {
      throw unsupportedError();
    }
  }

  function decodeUtf32(view, littleEndian) {
    if (view.length % 4) throw unsupportedError();
    var data = new DataView(view.buffer, view.byteOffset, view.byteLength);
    var chars = [];
    for (var i = 0; i < view.length; i += 4) {
      var cp = data.getUint32(i, littleEndian);
      if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) throw unsupportedError();
      chars.push(String.fromCodePoint(cp));
    }
    return chars.join("");
  }

  // Recognize UTF-16 without a BOM from the zero bytes beside ASCII.
  function guessUtf16(view) {
    if (view.length < 4 || view.length % 2) return "";
    var pairs = Math.min(view.length, 4096) / 2;
    var evenZeros = 0;
    var oddZeros = 0;
    for (var i = 0; i < pairs * 2; i += 2) {
      if (view[i] === 0) evenZeros += 1;
      if (view[i + 1] === 0) oddZeros += 1;
    }
    if (oddZeros * 10 >= pairs * 3 && evenZeros * 20 <= pairs) return "le";
    if (evenZeros * 10 >= pairs * 3 && oddZeros * 20 <= pairs) return "be";
    return "";
  }

  function lstripLeading(text) {
    var i = 0;
    while (i < text.length && LEADING.indexOf(text.charAt(i)) !== -1) i += 1;
    return text.slice(i);
  }

  function checkContent(text) {
    if (text.indexOf("\x00") !== -1) throw unsupportedError();
    var controls = text.match(CONTROL_RE);
    if (controls) {
      var pairs = text.match(/[\ud800-\udbff][\udc00-\udfff]/g);
      var length = text.length - (pairs ? pairs.length : 0);
      if (controls.length * 100 > length) throw unsupportedError();
    }

    var body = lstripLeading(text);
    var head = body.slice(0, 1024);
    if (PDF_START_RE.test(head) || DOCUMENT_RE.test(head)) throw unsupportedError();
    // PDF readers accept a header anywhere in the first 1024 bytes.
    if (PDF_RE.test(head) && text.slice(-1024).indexOf("%%EOF") !== -1) throw unsupportedError();

    var markup = asciiLower(head);
    while (markup.slice(0, 4) === "<!--") {
      var end = markup.indexOf("-->", 4);
      if (end === -1) break;
      markup = lstripLeading(markup.slice(end + 3));
    }
    if (MARKUP_RE.test(markup)) throw unsupportedError();
  }

  function decodeCustomerBytes(bytes) {
    var view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    for (var s = 0; s < BINARY_SIGNATURES.length; s += 1) {
      if (startsWithBytes(view, BINARY_SIGNATURES[s])) throw unsupportedError();
    }

    // UTF-32 comes first because its little-endian BOM begins like UTF-16's.
    if (startsWithBytes(view, "\xff\xfe\x00\x00")) return decodeUtf32(view.subarray(4), true);
    if (startsWithBytes(view, "\x00\x00\xfe\xff")) return decodeUtf32(view.subarray(4), false);
    if (startsWithBytes(view, "\xff\xfe")) return decodeUtf16(view.subarray(2), true);
    if (startsWithBytes(view, "\xfe\xff")) return decodeUtf16(view.subarray(2), false);
    var guessed = guessUtf16(view);
    if (guessed) return decodeUtf16(view, guessed === "le");

    try {
      var decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(view);
      if (decoded.charCodeAt(0) === 0xfeff) decoded = decoded.slice(1);
      return decoded;
    } catch (err) {
      var chars = new Array(view.length);
      for (var i = 0; i < view.length; i += 1) chars[i] = String.fromCharCode(view[i]);
      return chars.join("");
    }
  }

  function pythonFloatStr(n) {
    if (Number.isNaN(n)) return "nan";
    if (n === Infinity) return "inf";
    if (n === -Infinity) return "-inf";
    if (Object.is(n, -0)) return "-0.0";
    if (n === 0) return "0.0";

    var sign = n < 0 ? "-" : "";
    var abs = Math.abs(n);
    var expForm = abs.toExponential();
    var match = /^(\d)(?:\.(\d+))?e([+-]?\d+)$/.exec(expForm);
    if (!match) return sign + String(abs);
    var lead = match[1];
    var frac = match[2] || "";
    var exp = parseInt(match[3], 10);
    var digits = lead + frac;

    if (exp >= 16 || exp < -4) {
      var mant = frac ? lead + "." + frac : lead;
      var expSign = exp >= 0 ? "+" : "-";
      var expAbs = String(Math.abs(exp));
      if (expAbs.length < 2) expAbs = "0" + expAbs;
      return sign + mant + "e" + expSign + expAbs;
    }

    if (exp >= 0) {
      if (exp + 1 >= digits.length) {
        return sign + digits + repeat("0", exp + 1 - digits.length) + ".0";
      }
      return sign + digits.slice(0, exp + 1) + "." + digits.slice(exp + 1);
    }
    return sign + "0." + repeat("0", -exp - 1) + digits;
  }

  function repeat(ch, n) {
    var out = "";
    for (var i = 0; i < n; i += 1) out += ch;
    return out;
  }

  function JsonParser(text) {
    this.text = text;
    this.i = 0;
  }

  JsonParser.prototype.peek = function () {
    return this.i < this.text.length ? this.text.charAt(this.i) : "";
  };

  JsonParser.prototype.skipWs = function () {
    while (this.i < this.text.length) {
      var c = this.text.charAt(this.i);
      if (c === " " || c === "\t" || c === "\n" || c === "\r") this.i += 1;
      else break;
    }
  };

  JsonParser.prototype.parse = function () {
    this.skipWs();
    var value = this.parseValue();
    this.skipWs();
    if (this.i !== this.text.length) throw new Error("Extra data");
    return value;
  };

  JsonParser.prototype.parseValue = function () {
    this.skipWs();
    var c = this.peek();
    if (c === "{") return this.parseObject();
    if (c === "[") return this.parseArray();
    if (c === '"') return this.parseString();
    if (c === "t") return this.parseLiteral("true", true);
    if (c === "f") return this.parseLiteral("false", false);
    if (c === "n") return this.parseLiteral("null", null);
    if (c === "N") return this.parseLiteral("NaN", { kind: "float", value: NaN });
    if (c === "I") return this.parseLiteral("Infinity", { kind: "float", value: Infinity });
    if (c === "-" && this.text.slice(this.i, this.i + 9) === "-Infinity") {
      this.i += 9;
      return { kind: "float", value: -Infinity };
    }
    if (c === "-" || (c >= "0" && c <= "9")) return this.parseNumber();
    throw new Error("Invalid JSON");
  };

  JsonParser.prototype.parseLiteral = function (lit, value) {
    if (this.text.slice(this.i, this.i + lit.length) !== lit) throw new Error("Invalid JSON");
    this.i += lit.length;
    return value;
  };

  JsonParser.prototype.parseString = function () {
    this.i += 1;
    var out = "";
    while (this.i < this.text.length) {
      var c = this.text.charAt(this.i);
      this.i += 1;
      if (c === '"') return out;
      if (c === "\\") {
        if (this.i >= this.text.length) throw new Error("Invalid JSON");
        var e = this.text.charAt(this.i);
        this.i += 1;
        if (e === '"' || e === "\\" || e === "/") out += e;
        else if (e === "b") out += "\b";
        else if (e === "f") out += "\f";
        else if (e === "n") out += "\n";
        else if (e === "r") out += "\r";
        else if (e === "t") out += "\t";
        else if (e === "u") {
          var hex = this.text.slice(this.i, this.i + 4);
          if (!/^[0-9A-Fa-f]{4}$/.test(hex)) throw new Error("Invalid JSON");
          out += String.fromCharCode(parseInt(hex, 16));
          this.i += 4;
        } else throw new Error("Invalid JSON");
      } else if (c.charCodeAt(0) < 0x20) {
        throw new Error("Invalid JSON");
      } else {
        out += c;
      }
    }
    throw new Error("Invalid JSON");
  };

  JsonParser.prototype.parseNumber = function () {
    var start = this.i;
    if (this.peek() === "-") this.i += 1;
    if (this.peek() === "0") {
      this.i += 1;
    } else if (this.peek() >= "1" && this.peek() <= "9") {
      this.i += 1;
      while (this.peek() >= "0" && this.peek() <= "9") this.i += 1;
    } else {
      throw new Error("Invalid JSON");
    }
    var isFloat = false;
    if (this.peek() === ".") {
      isFloat = true;
      this.i += 1;
      if (!(this.peek() >= "0" && this.peek() <= "9")) throw new Error("Invalid JSON");
      while (this.peek() >= "0" && this.peek() <= "9") this.i += 1;
    }
    var expCh = this.peek();
    if (expCh === "e" || expCh === "E") {
      isFloat = true;
      this.i += 1;
      if (this.peek() === "+" || this.peek() === "-") this.i += 1;
      if (!(this.peek() >= "0" && this.peek() <= "9")) throw new Error("Invalid JSON");
      while (this.peek() >= "0" && this.peek() <= "9") this.i += 1;
    }
    var raw = this.text.slice(start, this.i);
    if (!isFloat) {
      if (raw === "-0") return { kind: "int", text: "0" };
      return { kind: "int", text: raw };
    }
    return { kind: "float", value: Number(raw) };
  };

  JsonParser.prototype.parseArray = function () {
    this.i += 1;
    var items = [];
    this.skipWs();
    if (this.peek() === "]") {
      this.i += 1;
      return items;
    }
    while (true) {
      items.push(this.parseValue());
      this.skipWs();
      var c = this.peek();
      if (c === ",") {
        this.i += 1;
        this.skipWs();
        if (this.peek() === "]") throw new Error("Invalid JSON");
        continue;
      }
      if (c === "]") {
        this.i += 1;
        return items;
      }
      throw new Error("Invalid JSON");
    }
  };

  JsonParser.prototype.parseObject = function () {
    this.i += 1;
    var obj = { kind: "object", entries: [] };
    var index = {};
    this.skipWs();
    if (this.peek() === "}") {
      this.i += 1;
      return obj;
    }
    while (true) {
      this.skipWs();
      if (this.peek() !== '"') throw new Error("Invalid JSON");
      var key = this.parseString();
      this.skipWs();
      if (this.peek() !== ":") throw new Error("Invalid JSON");
      this.i += 1;
      var value = this.parseValue();
      if (Object.prototype.hasOwnProperty.call(index, key)) {
        obj.entries[index[key]][1] = value;
      } else {
        index[key] = obj.entries.length;
        obj.entries.push([key, value]);
      }
      this.skipWs();
      var c = this.peek();
      if (c === ",") {
        this.i += 1;
        this.skipWs();
        if (this.peek() === "}") throw new Error("Invalid JSON");
        continue;
      }
      if (c === "}") {
        this.i += 1;
        return obj;
      }
      throw new Error("Invalid JSON");
    }
  };

  function jsonLoads(text) {
    return new JsonParser(text).parse();
  }

  function jsonLoadsOk(text) {
    try {
      jsonLoads(text);
      return true;
    } catch (err) {
      return false;
    }
  }

  function isNdjson(stripped) {
    var rawLines = pySplitlines(stripped);
    var lines = [];
    for (var i = 0; i < rawLines.length; i += 1) {
      var line = pyStrip(rawLines[i]);
      if (line) lines.push(line);
    }
    if (lines.length < 2) return false;
    var parsedAnyContainer = false;
    for (var j = 0; j < lines.length; j += 1) {
      var first = lines[j].charAt(0);
      if (first !== "{" && first !== "[") return false;
      var value;
      try {
        value = jsonLoads(lines[j]);
      } catch (err) {
        return false;
      }
      if (Array.isArray(value) || (value && value.kind === "object")) {
        parsedAnyContainer = true;
      } else {
        return false;
      }
    }
    return parsedAnyContainer;
  }

  function looksLikeJson(stripped) {
    if (!stripped) return false;
    var first = stripped.charAt(0);
    if (first === "{" || first === "[") {
      if (jsonLoadsOk(stripped)) return true;
      return isNdjson(stripped);
    }
    if (first === '"') {
      var value;
      try {
        value = jsonLoads(stripped);
      } catch (err) {
        return isNdjson(stripped);
      }
      return typeof value === "string" || Array.isArray(value) || (value && value.kind === "object");
    }
    return isNdjson(stripped);
  }

  function maxByCount(map) {
    var bestKey = null;
    var best = -1;
    map.forEach(function (count, key) {
      if (count > best) {
        best = count;
        bestKey = key;
      }
    });
    return bestKey;
  }

  function sniffQuoteAndDelimiter(data, delimiters) {
    var patterns = [
      /(?<delim>[^\p{L}\p{N}_\n"'])(?<space> ?)(?<quote>["'])[\s\S]*?\k<quote>\k<delim>/gu,
      /(?:^|\n)(?<quote>["'])[\s\S]*?\k<quote>(?<delim>[^\p{L}\p{N}_\n"'])(?<space> ?)/gmu,
      /(?<delim>[^\p{L}\p{N}_\n"'])(?<space> ?)(?<quote>["'])[\s\S]*?\k<quote>(?:$|\n)/gmu,
      /(?:^|\n)(?<quote>["'])[\s\S]*?\k<quote>(?:$|\n)/gmu,
    ];
    var matches = [];
    var used = null;
    for (var p = 0; p < patterns.length; p += 1) {
      matches = Array.from(data.matchAll(patterns[p]));
      if (matches.length) {
        used = patterns[p];
        break;
      }
    }
    if (!matches.length) return { quotechar: "", doublequote: false, delimiter: null, skipinitialspace: 0 };

    var quotes = new Map();
    var delims = new Map();
    var spaces = 0;
    for (var i = 0; i < matches.length; i += 1) {
      var g = matches[i].groups || {};
      if (g.quote) quotes.set(g.quote, (quotes.get(g.quote) || 0) + 1);
      if (g.delim && (delimiters == null || delimiters.indexOf(g.delim) !== -1)) {
        delims.set(g.delim, (delims.get(g.delim) || 0) + 1);
      }
      if (g.space) spaces += 1;
    }

    var quotechar = maxByCount(quotes);
    var delim;
    var skipinitialspace;
    if (delims.size) {
      delim = maxByCount(delims);
      skipinitialspace = delims.get(delim) === spaces ? 1 : 0;
      if (delim === "\n") delim = "";
    } else {
      delim = "";
      skipinitialspace = 0;
    }

    var escapedDelim = delim.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    var dq = new RegExp(
      "((" +
        escapedDelim +
        ")|^)\\W*" +
        quotechar +
        "[^" +
        escapedDelim +
        "\\n]*" +
        quotechar +
        "[^" +
        escapedDelim +
        "\\n]*" +
        quotechar +
        "\\W*((" +
        escapedDelim +
        ")|$)",
      "m"
    );
    var doublequote = dq.test(data);
    return {
      quotechar: quotechar,
      doublequote: doublequote,
      delimiter: delim,
      skipinitialspace: skipinitialspace,
    };
  }

  function sniffDelimiter(data, delimiters) {
    var lines = data.split("\n").filter(function (line) {
      return line.length > 0;
    });
    var ascii = [];
    for (var c = 0; c < 127; c += 1) ascii.push(String.fromCharCode(c));

    var chunkLength = Math.min(10, lines.length);
    var iteration = 0;
    var charFrequency = {};
    var modes = {};
    var delims = {};
    var start = 0;
    var end = chunkLength;

    while (start < lines.length) {
      iteration += 1;
      for (var li = start; li < end && li < lines.length; li += 1) {
        var line = lines[li];
        for (var ai = 0; ai < ascii.length; ai += 1) {
          var ch = ascii[ai];
          if (!charFrequency[ch]) charFrequency[ch] = {};
          var freq = 0;
          for (var k = 0; k < line.length; k += 1) if (line.charAt(k) === ch) freq += 1;
          charFrequency[ch][freq] = (charFrequency[ch][freq] || 0) + 1;
        }
      }

      Object.keys(charFrequency).forEach(function (char) {
        var items = Object.keys(charFrequency[char]).map(function (freqKey) {
          return [Number(freqKey), charFrequency[char][freqKey]];
        });
        if (items.length === 1 && items[0][0] === 0) return;
        if (items.length > 1) {
          var mode = items[0];
          for (var i = 1; i < items.length; i += 1) {
            if (items[i][1] > mode[1]) mode = items[i];
          }
          var others = 0;
          for (var j = 0; j < items.length; j += 1) {
            if (items[j] !== mode) others += items[j][1];
          }
          modes[char] = [mode[0], mode[1] - others];
        } else {
          modes[char] = items[0];
        }
      });

      var modeList = Object.keys(modes).map(function (char) {
        return [char, modes[char]];
      });
      var total = Math.min(chunkLength * iteration, lines.length);
      var consistency = 1.0;
      var threshold = 0.9;
      delims = {};
      while (Object.keys(delims).length === 0 && consistency >= threshold) {
        for (var m = 0; m < modeList.length; m += 1) {
          var key = modeList[m][0];
          var val = modeList[m][1];
          if (val[0] > 0 && val[1] > 0) {
            if (val[1] / total >= consistency && (delimiters == null || delimiters.indexOf(key) !== -1)) {
              delims[key] = val;
            }
          }
        }
        consistency -= 0.01;
      }

      var delimKeys = Object.keys(delims);
      if (delimKeys.length === 1) {
        var only = delimKeys[0];
        var first = lines[0] || "";
        return {
          delimiter: only,
          skipinitialspace: countChar(first, only) === countPair(first, only) ? 1 : 0,
        };
      }

      start = end;
      end += chunkLength;
    }

    var remaining = Object.keys(delims);
    if (!remaining.length) return { delimiter: "", skipinitialspace: 0 };

    if (remaining.length > 1) {
      var preferred = [",", "\t", ";", " ", ":"];
      for (var p = 0; p < preferred.length; p += 1) {
        if (remaining.indexOf(preferred[p]) !== -1) {
          var pref = preferred[p];
          var firstLine = lines[0] || "";
          return {
            delimiter: pref,
            skipinitialspace: countChar(firstLine, pref) === countPair(firstLine, pref) ? 1 : 0,
          };
        }
      }
    }

    var items = remaining.map(function (key) {
      return [delims[key], key];
    });
    items.sort(function (a, b) {
      if (a[0][0] !== b[0][0]) return a[0][0] - b[0][0];
      if (a[0][1] !== b[0][1]) return a[0][1] - b[0][1];
      return a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0;
    });
    var chosen = items[items.length - 1][1];
    var head = lines[0] || "";
    return {
      delimiter: chosen,
      skipinitialspace: countChar(head, chosen) === countPair(head, chosen) ? 1 : 0,
    };
  }

  function countChar(text, ch) {
    var n = 0;
    for (var i = 0; i < text.length; i += 1) if (text.charAt(i) === ch) n += 1;
    return n;
  }

  function countPair(text, delim) {
    var n = 0;
    var pair = delim + " ";
    var idx = 0;
    while (true) {
      var found = text.indexOf(pair, idx);
      if (found === -1) break;
      n += 1;
      idx = found + pair.length;
    }
    return n;
  }

  function sniffCsv(sample, delimiters) {
    var guessed = sniffQuoteAndDelimiter(sample, delimiters);
    var delimiter = guessed.delimiter;
    var skipinitialspace = guessed.skipinitialspace;
    var quotechar = guessed.quotechar;
    var doublequote = guessed.doublequote;
    if (!delimiter) {
      var fallback = sniffDelimiter(sample, delimiters);
      delimiter = fallback.delimiter;
      skipinitialspace = fallback.skipinitialspace;
    }
    if (!delimiter) throw new Error("Could not determine delimiter");
    return {
      delimiter: delimiter,
      quotechar: quotechar || '"',
      doublequote: doublequote,
      skipinitialspace: !!skipinitialspace,
    };
  }

  function excelDialect() {
    return {
      delimiter: ",",
      quotechar: '"',
      doublequote: true,
      skipinitialspace: false,
    };
  }

  function parseCsv(text, dialect) {
    var rows = [];
    var row = [];
    var field = "";
    var i = 0;
    var inQuotes = false;
    var atFieldStart = true;
    var sawAny = false;
    var delim = dialect.delimiter;
    var quote = dialect.quotechar;
    var doublequote = dialect.doublequote;
    var skip = dialect.skipinitialspace;

    function endField() {
      row.push(field);
      field = "";
      atFieldStart = true;
    }

    function endRow() {
      endField();
      rows.push(row);
      row = [];
    }

    while (i < text.length) {
      sawAny = true;
      var c = text.charAt(i);

      if (inQuotes) {
        if (c === quote) {
          if (doublequote && text.charAt(i + 1) === quote) {
            field += quote;
            i += 2;
            continue;
          }
          inQuotes = false;
          i += 1;
          continue;
        }
        field += c;
        i += 1;
        continue;
      }

      if (atFieldStart && skip && c === " ") {
        i += 1;
        continue;
      }

      if (c === quote && atFieldStart) {
        inQuotes = true;
        atFieldStart = false;
        i += 1;
        continue;
      }

      if (c === delim) {
        endField();
        i += 1;
        continue;
      }

      if (c === "\n" || c === "\r") {
        endRow();
        if (c === "\r" && text.charAt(i + 1) === "\n") i += 2;
        else i += 1;
        continue;
      }

      field += c;
      atFieldStart = false;
      i += 1;
    }

    if (sawAny || row.length || field) {
      if (!(text.length && (text.charAt(text.length - 1) === "\n" || text.charAt(text.length - 1) === "\r") && !row.length && !field && !inQuotes)) {
        endRow();
      } else if (row.length || field) {
        endRow();
      }
    }
    return rows;
  }

  function looksLikeCsv(stripped) {
    if (!stripped) return false;
    var sampleLines = [];
    var split = pySplitlines(stripped);
    for (var i = 0; i < split.length && sampleLines.length < 20; i += 1) {
      if (pyStrip(split[i])) sampleLines.push(split[i]);
    }
    if (!sampleLines.length) return false;
    var sample = sampleLines.join("\n");
    var dialect;
    try {
      dialect = sniffCsv(sample, ",;\t|");
    } catch (err) {
      return false;
    }
    var rows = parseCsv(stripped, dialect).filter(function (row) {
      for (var r = 0; r < row.length; r += 1) if (pyStrip(row[r])) return true;
      return false;
    });
    if (!rows.length) return false;
    var widths = rows.map(function (row) {
      return row.length;
    });
    var maxWidth = Math.max.apply(null, widths);
    if (maxWidth < 2) return false;
    var counts = {};
    for (var w = 0; w < widths.length; w += 1) counts[widths[w]] = (counts[widths[w]] || 0) + 1;
    var modal = widths[0];
    var modalCount = -1;
    Object.keys(counts).forEach(function (key) {
      var width = Number(key);
      if (counts[key] > modalCount) {
        modalCount = counts[key];
        modal = width;
      } else if (counts[key] === modalCount) {
        // Python max(set, key=count) keeps the first max among set iteration.
        // Widths are small ints; prefer the already chosen unless a later unique count is higher.
      }
    });
    // Recompute modal the way Python does: max(set(widths), key=widths.count)
    var unique = [];
    widths.forEach(function (width) {
      if (unique.indexOf(width) === -1) unique.push(width);
    });
    modal = unique[0];
    unique.forEach(function (width) {
      if (counts[width] > counts[modal]) modal = width;
    });
    var matching = 0;
    for (var m = 0; m < widths.length; m += 1) if (widths[m] === modal) matching += 1;
    return matching >= Math.max(1, Math.trunc(0.6 * widths.length)) && modal >= 2;
  }

  function detectFormat(filename, text) {
    var suffix = checkExtension(filename);
    checkContent(text);
    var stripped = pyStrip(lstripBom(text));
    if (looksLikeJson(stripped)) return "json";
    if (suffix === ".csv" || looksLikeCsv(stripped)) return "csv";
    return "txt";
  }

  function normalizeTxt(text) {
    var normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    if (normalized && normalized.charAt(normalized.length - 1) !== "\n") normalized += "\n";
    return normalized;
  }

  function csvDialect(text) {
    var lines = pySplitlines(text).filter(function (line) {
      return pyStrip(line);
    });
    var sample = lines.join("\n").slice(0, 4096);
    if (sample) {
      try {
        return sniffCsv(sample, ",;\t|");
      } catch (err) {
        // fall through
      }
    }
    return excelDialect();
  }

  function csvToTxt(text) {
    var stripped = lstripBom(text);
    var dialect = csvDialect(stripped);
    var rows = parseCsv(stripped, dialect);
    var values = [];
    for (var i = 0; i < rows.length; i += 1) {
      for (var j = 0; j < rows[i].length; j += 1) {
        var cell = normalizeTxt(rows[i][j]);
        if (cell.charAt(cell.length - 1) === "\n") cell = cell.slice(0, -1);
        values.push(cell);
      }
    }
    if (!values.length) return "";
    return values.join("\n") + "\n";
  }

  function parseJsonDocuments(stripped) {
    try {
      return [jsonLoads(stripped)];
    } catch (err) {
      var documents = [];
      var lines = pySplitlines(stripped);
      for (var i = 0; i < lines.length; i += 1) {
        var line = pyStrip(lines[i]);
        if (!line) continue;
        documents.push(jsonLoads(line));
      }
      return documents;
    }
  }

  function jsonLeafString(value) {
    if (value && value.kind === "int") return value.text;
    if (value && value.kind === "float") return pythonFloatStr(value.value);
    return String(value);
  }

  function collectJsonValues(value, out) {
    if (value && value.kind === "object") {
      for (var i = 0; i < value.entries.length; i += 1) {
        out.push(String(value.entries[i][0]));
        collectJsonValues(value.entries[i][1], out);
      }
      return;
    }
    if (Array.isArray(value)) {
      for (var j = 0; j < value.length; j += 1) collectJsonValues(value[j], out);
      return;
    }
    if (value === null) {
      out.push("null");
      return;
    }
    if (value === true) {
      out.push("true");
      return;
    }
    if (value === false) {
      out.push("false");
      return;
    }
    var rendered = normalizeTxt(jsonLeafString(value));
    if (rendered.charAt(rendered.length - 1) === "\n") rendered = rendered.slice(0, -1);
    out.push(rendered);
  }

  function jsonToTxt(text) {
    var stripped = pyStrip(lstripBom(text));
    var documents = parseJsonDocuments(stripped);
    var values = [];
    for (var i = 0; i < documents.length; i += 1) collectJsonValues(documents[i], values);
    if (!values.length) return "";
    return values.join("\n") + "\n";
  }

  function convertToTxt(text, detectedFormat) {
    if (detectedFormat === "json") return jsonToTxt(text);
    if (detectedFormat === "csv") return csvToTxt(text);
    if (detectedFormat === "txt") return normalizeTxt(text);
    throw new Error("Unsupported format: " + detectedFormat);
  }

  function extractLfsObjects(text) {
    var seen = {};
    var objects = [];
    OID_RE.lastIndex = 0;
    var match;
    while ((match = OID_RE.exec(text))) {
      var oid = match[1].toLowerCase();
      if (seen[oid]) continue;
      seen[oid] = true;
      objects.push(oid);
    }
    return objects;
  }

  function objectsToTxt(objects) {
    if (!objects.length) return "";
    return objects.join("\n") + "\n";
  }

  function stemOf(filename) {
    var base = String(filename || "customer").split(/[/\\]/).pop() || "customer";
    var dot = base.lastIndexOf(".");
    if (dot <= 0) return base;
    return base.slice(0, dot);
  }

  function processCustomerText(filename, text) {
    var detected = detectFormat(filename, text);
    var converted = convertToTxt(text, detected);
    var objects = extractLfsObjects(converted);
    return {
      filename: filename,
      stem: stemOf(filename),
      detectedFormat: detected,
      convertedText: converted,
      objects: objects,
      objectsText: objectsToTxt(objects),
      convertedDownloadText: objectsToTxt(objects),
      objectCount: objects.length,
      empty: text.length === 0,
    };
  }

  function processCustomerBytes(filename, bytes) {
    checkExtension(filename);
    var text = decodeCustomerBytes(bytes);
    return processCustomerText(filename, text);
  }

  var api = {
    UNSUPPORTED_MESSAGE: UNSUPPORTED_MESSAGE,
    decodeCustomerBytes: decodeCustomerBytes,
    detectFormat: detectFormat,
    convertToTxt: convertToTxt,
    extractLfsObjects: extractLfsObjects,
    objectsToTxt: objectsToTxt,
    processCustomerText: processCustomerText,
    processCustomerBytes: processCustomerBytes,
    sniffCsv: sniffCsv,
  };

  root.LfsTool = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
