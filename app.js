/*
  画像→OCR→Markdown 単一ページ版
  - Tesseract.js v2.1.5（CDN）を使用
  - lang: jpn+eng, langPath: https://tessdata.projectnaptha.com/4.0.0
  - 大きな画像は長辺 ~2000px に縮小してから OCR
  - 進捗と処理中文件名の表示、エラー継続可能
  - Markdown 整形（空行圧縮、箇条書き正規化、見出し推定に '## '）
  - 複数画像を '---' 区切りで結合
*/

(() => {
  const $ = (sel) => document.querySelector(sel);
  const fileInput = $('#fileInput');
  const dropZone = $('#dropZone');
  const progressEl = $('#progress');
  const progressPct = $('#progress-pct');
  const currentFileEl = $('#current-file');
  const resultEl = $('#result');
  const copyBtn = $('#copyBtn');
  const saveBtn = $('#saveBtn');
  const cancelBtn = $('#cancelBtn');
  const errorsEl = $('#errors');

  // --- Tesseract worker (lazy init) ---
  let worker; // actual worker instance
  let workerReadyPromise; // promise that resolves when ready
  let cancelRequested = false; // user-cancel flag

  function initWorkerOnce() {
    if (workerReadyPromise) return workerReadyPromise;
    if (!window.Tesseract) {
      // Defensive: Tesseract script failed to load
      return Promise.reject(new Error('Tesseract.js が読み込めませんでした。ネットワークをご確認ください。'));
    }
    const { createWorker } = window.Tesseract;
    worker = createWorker({
      // Pin stable CDN paths compatible with v2.1.5
      workerPath: 'https://cdn.jsdelivr.net/npm/tesseract.js@2.1.5/dist/worker.min.js',
      corePath: 'https://cdn.jsdelivr.net/npm/tesseract.js-core@2.2.0/tesseract-core.wasm.js',
      langPath: 'https://tessdata.projectnaptha.com/4.0.0',
      logger: (m) => {
        if (m && typeof m.progress === 'number') {
          // Per-file progress; overall handled in process loop
          setProgress(Math.round(m.progress * 100));
        }
      },
    });

    workerReadyPromise = (async () => {
      await worker.load();
      await worker.loadLanguage('jpn+eng');
      await worker.initialize('jpn+eng');
    })().catch((e) => {
      // Reset so a later attempt can retry
      workerReadyPromise = undefined;
      throw e;
    });
    return workerReadyPromise;
  }

  // --- UI helpers ---
  function setProgress(pct) {
    const val = Math.max(0, Math.min(100, pct | 0));
    progressEl.value = val;
    progressPct.textContent = `${val}%`;
  }
  function setCurrentFile(name) {
    currentFileEl.textContent = name ? `処理中: ${name}` : '';
  }
  function appendError(msg) {
    const div = document.createElement('div');
    div.className = 'item';
    div.textContent = msg;
    errorsEl.appendChild(div);
  }
  function resetUI() {
    errorsEl.innerHTML = '';
    setProgress(0);
    setCurrentFile('');
    resultEl.value = '';
    copyBtn.disabled = true;
    saveBtn.disabled = true;
    cancelBtn.disabled = true;
  }

  // --- File intake ---
  dropZone.addEventListener('click', () => fileInput.click());
  dropZone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); }
  });
  dropZone.addEventListener('dragover', (e) => { e.preventDefault(); dropZone.classList.add('dragover'); });
  dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragover'));
  dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropZone.classList.remove('dragover');
    const files = [...(e.dataTransfer?.files || [])].filter(isImageFile);
    if (files.length) handleFiles(files);
  });
  fileInput.addEventListener('change', (e) => {
    const files = [...(e.target.files || [])].filter(isImageFile);
    if (files.length) handleFiles(files);
    fileInput.value = '';
  });

  // クリップボード貼り付け（window 単位）
  window.addEventListener('paste', (e) => {
    const dt = e.clipboardData;
    if (!dt) return;

    // dt.files を優先して画像を抽出
    let images = [...(dt.files || [])].filter(isImageFile);

    // 見つからなければ dt.items から取得
    if (images.length === 0 && dt.items && dt.items.length) {
      images = [...dt.items]
        .map((it) => (it.kind === 'file' ? it.getAsFile() : null))
        .filter(Boolean)
        .filter(isImageFile);
    }

    if (images.length > 0) {
      // 画像がある場合は標準貼り付けを抑制し、既存フローへ
      e.preventDefault();
      handleFiles(images);
      return;
    }

    // 非画像のみの場合は、テキスト入力を邪魔しない条件でエラー表示
    const ae = document.activeElement;
    const tag = (ae && ae.tagName) || '';
    const isEditable =
      (tag === 'TEXTAREA') ||
      (tag === 'INPUT') ||
      (ae && ae.isContentEditable === true);
    if (!isEditable) {
      appendError('クリップボードに画像が見つかりません。');
    }
  });

  function isImageFile(f) { return f && f.type.startsWith('image/'); }

  async function handleFiles(files) {
    resetUI();
    cancelRequested = false;
    try {
      await initWorkerOnce();
    } catch (e) {
      appendError(`初期化エラー: ${e.message || e}`);
      return;
    }

    // Sort by name for determinism (optional)
    files = [...files].sort((a,b) => a.name.localeCompare(b.name, 'ja'));

    let outputs = [];
    const total = files.length;
    let finished = 0;

    // Enable cancel button during OCR
    cancelBtn.disabled = false;
    const onCancelClick = async () => {
      if (cancelRequested) return;
      cancelRequested = true;
      setCurrentFile('キャンセル要求中…');
      try { await terminateWorkerSilently(); } catch (_) {}
    };
    cancelBtn.addEventListener('click', onCancelClick, { once: true });

    for (const file of files) {
      if (cancelRequested) break;
      setCurrentFile(file.name);
      setProgress(Math.round((finished / total) * 100));
      try {
        const prepped = await prepareImageForOCR(file, 2000);
        const { data } = await worker.recognize(prepped);
        const md = toMarkdown(data.text || '');
        outputs.push(md.trim());
      } catch (e) {
        // If canceled mid-task, exit the loop gracefully
        if (cancelRequested) {
          appendError('ユーザー操作により処理を中断しました。');
          break;
        }
        console.error(e);
        appendError(`エラー (${file.name}): ${e.message || e}`);
        // Keep going; add a placeholder so image boundaries are preserved
        outputs.push(`<!-- OCR エラー: ${file.name} -->`);
      }
      finished += 1;
      setProgress(Math.round((finished / total) * 100));
    }

    // Join with '---' separators
    const joined = outputs.filter(Boolean).join("\n\n---\n\n");
    resultEl.value = joined + (joined.endsWith('\n') ? '' : '\n');
    copyBtn.disabled = resultEl.value.trim().length === 0;
    saveBtn.disabled = copyBtn.disabled;
    setCurrentFile(cancelRequested ? 'キャンセルしました' : '完了');
    cancelBtn.disabled = true;
  }

  // --- Image prep: resize if longer edge > maxSide ---
  async function prepareImageForOCR(file, maxSide = 2000) {
    const imgURL = URL.createObjectURL(file);
    try {
      const img = await loadImage(imgURL);
      const { width, height } = img;
      const longer = Math.max(width, height);
      if (longer <= maxSide) {
        return file; // no resize needed
      }
      const scale = maxSide / longer;
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(width * scale);
      canvas.height = Math.round(height * scale);

      const ctx = canvas.getContext('2d');
      // Better downscale quality in some browsers
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

      const type = file.type && file.type.startsWith('image/png') ? 'image/png' : 'image/jpeg';
      const blob = await new Promise((res, rej) => canvas.toBlob((b) => b ? res(b) : rej(new Error('toBlob 失敗')), type, 0.92));
      return blob;
    } finally {
      URL.revokeObjectURL(imgURL);
    }
  }

  function loadImage(url) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('画像の読み込みに失敗しました'));
      img.src = url;
    });
  }

  // --- Markdown formatting ---
  function toMarkdown(text) {
    const lines = (text || '').split(/\r?\n/);
    const out = [];

    const bulletRegex = /^[\s　]*([•·・●○◇◆►＞>※\-*\-–—▪︎▸➤])([\s　]*)/;
    const bulletNoSpaceDot = /^[\s　]*・(?=\S)/; // e.g., 「・項目」→ 「- 項目」
    const numberedRegex = /^[\s　]*(\d+)[\.)・]\s*/;

    const isHeadingCandidate = (s) => {
      if (!s) return false;
      if (/^#+\s/.test(s)) return false;          // already header
      if (bulletRegex.test(s) || numberedRegex.test(s)) return false; // list
      if (s.length < 3 || s.length > 40) return false; // too short/long
      if (/[。．\.、,!.！!？?]$/.test(s)) return false; // ends like a sentence
      // Low punctuation density and mostly text
      const punct = s.match(/[、。．\.・,;:!！!？?]/g)?.length || 0;
      if (punct > 1) return false;
      return true;
    };

    for (let i = 0; i < lines.length; i++) {
      let s = (lines[i] || '').trim();

      // Normalize bullets
      if (bulletNoSpaceDot.test(s)) s = s.replace(bulletNoSpaceDot, '- ');
      if (bulletRegex.test(s)) s = s.replace(bulletRegex, '- ');

      // Normalize numbered list to "1. " (keep number)
      if (numberedRegex.test(s)) s = s.replace(numberedRegex, (m, d) => `${d}. `);

      // Heading heuristic when surrounded by blanks
      const prevBlank = (out.length === 0) || out[out.length - 1] === '';
      const nextRaw = i + 1 < lines.length ? (lines[i + 1] || '').trim() : '';
      const nextBlank = nextRaw === '';
      if (isHeadingCandidate(s) && (prevBlank && nextBlank)) {
        s = `## ${s}`;
      }

      // Collapse multiple blank lines: never push more than one
      if (s === '') {
        if (out.length === 0 || out[out.length - 1] === '') continue;
        out.push('');
      } else {
        out.push(s);
      }
    }

    return out.join('\n').replace(/[\n]{3,}/g, '\n\n');
  }

  // --- Actions ---
  async function terminateWorkerSilently() {
    try {
      if (worker && typeof worker.terminate === 'function') {
        await worker.terminate();
      }
    } finally {
      // Reset worker so next run re-inits cleanly
      worker = undefined;
      workerReadyPromise = undefined;
    }
  }

  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(resultEl.value);
      copyBtn.textContent = 'コピーしました';
      setTimeout(() => (copyBtn.textContent = 'コピー'), 1200);
    } catch (e) {
      appendError('コピーに失敗しました。ブラウザの権限をご確認ください。');
    }
  });

  saveBtn.addEventListener('click', () => {
    const text = resultEl.value || '';
    const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `ocr-note-${timestampYYYYMMDDHHmm()}.md`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      URL.revokeObjectURL(a.href);
      a.remove();
    }, 0);
  });

  function timestampYYYYMMDDHHmm(d = new Date()) {
    const pad = (n, w=2) => String(n).padStart(w, '0');
    const yyyy = d.getFullYear();
    const MM = pad(d.getMonth() + 1);
    const dd = pad(d.getDate());
    const HH = pad(d.getHours());
    const mm = pad(d.getMinutes());
    return `${yyyy}${MM}${dd}-${HH}${mm}`;
  }
})();
