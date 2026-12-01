/* Preview file Nimbus. Dimuat SETELAH script utama di index.html dan menggantikan fungsi preview() bawaan.
   Semua library (Word, Excel, PDF) diambil dari /vendor di server Nimbus sendiri, tanpa internet/CDN. */
(() => {
  const VENDOR = { mammoth: '/vendor/mammoth.browser.min.js', XLSX: '/vendor/xlsx.full.min.js', pdfjsLib: '/vendor/pdf.min.js' };
  const load = g => window[g] ? Promise.resolve() : new Promise((ok, no) => {
    const s = document.createElement('script');
    s.src = VENDOR[g];
    s.onload = () => window[g] ? ok() : no(new Error('Library ' + g + ' gagal dibaca'));
    s.onerror = () => no(new Error('File ' + VENDOR[g] + ' tidak ditemukan. Salin folder public/vendor ke server Nimbus.'));
    document.head.append(s);
  });
  const H = 'calc(92vh - 80px)'; // tinggi area preview, supaya tidak pernah menciut jadi kosong
  const DOC_CSS = '<style>body{font:15px/1.6 system-ui,sans-serif;max-width:860px;margin:20px auto;padding:0 16px;color:#111}img{max-width:100%}table{border-collapse:collapse;font-size:13px}td,th{border:1px solid #ccc;padding:3px 8px;vertical-align:top}</style>';

  window.preview = async function (bucket, o) {
    const url = `/buckets/${bucket}/objects/${enc(o.key)}`;
    const name = o.key.split('/').pop();
    const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
    const k = kindOf(ext, o.contentType);
    const urls = [];

    const bd = el('div', { class: 'bd' }, el('div', { class: 'loading' }, 'Memuat…'));
    const onKey = e => { if (e.key === 'Escape') close(); };
    const close = () => { urls.forEach(u => URL.revokeObjectURL(u)); m.remove(); document.removeEventListener('keydown', onKey); };
    const m = el('div', { id: 'pv', onclick: e => { if (e.target === m) close(); } },
      el('div', { class: 'box' },
        el('div', { class: 'hd' },
          el('b', {}, name), el('span', { class: 'meta' }, fmt(o.size)),
          el('a', { class: 'btn sm', href: url + '?download=1' }, 'Unduh'),
          el('button', { class: 'btn sm', onclick: close }, 'Tutup')),
        bd));
    document.body.append(m);
    document.addEventListener('keydown', onKey);

    const show = (...n) => bd.replaceChildren(...n);
    const frameStyle = `width:100%;flex:1 1 auto;min-height:${H};border:0;background:#fff`;
    const frame = html => el('iframe', { sandbox: '', style: frameStyle, srcdoc: DOC_CSS + html });
    const buf = async () => {
      const r = await fetch(url, { credentials: 'same-origin' });
      if (!r.ok) throw new Error('Gagal memuat file (HTTP ' + r.status + ')');
      return r.arrayBuffer();
    };
    const blobUrl = (data, type) => { const u = URL.createObjectURL(new Blob([data], { type })); urls.push(u); return u; };

    try {
      if ((k === 'docx' || k === 'xls') && o.size > 20 * 1024 * 1024)
        throw new Error('File terlalu besar untuk dipratinjau di browser (maks 20 MB). Silakan unduh.');

      if (k === 'img') {
        show(el('img', { src: blobUrl(await buf(), MIMES[ext] || o.contentType), alt: name }));
      } else if (k === 'pdf') {
        const data = await buf();
        try {
          await load('pdfjsLib');
          pdfjsLib.GlobalWorkerOptions.workerSrc = '/vendor/pdf.worker.min.js';
          const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(data.slice(0)) }).promise;
          const pages = el('div', { style: `flex:none;align-self:stretch;height:${H};overflow:auto;display:grid;gap:12px;justify-items:center;align-content:start;padding:14px` });
          show(pages);
          const total = Math.min(pdf.numPages, 100);
          for (let i = 1; i <= total; i++) {
            const page = await pdf.getPage(i);
            const vp = page.getViewport({ scale: 1.5 });
            const c = el('canvas', { style: 'max-width:100%;height:auto;background:#fff;box-shadow:0 2px 12px rgba(0,0,0,.25)' });
            c.width = vp.width; c.height = vp.height;
            pages.append(c);
            await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
          }
          if (pdf.numPages > total) pages.append(el('p', { class: 'muted' }, `Menampilkan ${total} halaman pertama dari ${pdf.numPages}. Unduh untuk file lengkap.`));
        } catch (e) { // cadangan: penampil PDF bawaan browser
          console.error('pdf.js gagal, memakai penampil browser:', e);
          show(el('iframe', { style: frameStyle, src: blobUrl(data, 'application/pdf') }));
        }
      } else if (k === 'vid') {
        show(el('video', { src: url, controls: '', autoplay: '' }));
      } else if (k === 'aud') {
        show(el('audio', { src: url, controls: '', autoplay: '' }));
      } else if (k === 'text') {
        const r = await fetch(url, { headers: { Range: 'bytes=0-1048575' }, credentials: 'same-origin' });
        if (!r.ok) throw new Error('Gagal memuat file (HTTP ' + r.status + ')');
        let t = await r.text();
        if (ext === 'json' && o.size <= 1048576) { try { t = JSON.stringify(JSON.parse(t), null, 2); } catch {} }
        show(...(o.size > 1048576 ? [el('div', { class: 'muted', style: 'padding:8px 16px;font-size:12px;align-self:stretch' }, 'Menampilkan 1 MB pertama. Unduh untuk file lengkap.')] : []), el('pre', {}, t));
      } else if (k === 'docx') {
        await load('mammoth');
        const r = await mammoth.convertToHtml({ arrayBuffer: await buf() });
        show(frame(r.value || '<p>Dokumen kosong.</p>'));
      } else if (k === 'xls') {
        await load('XLSX');
        const wb = XLSX.read(new Uint8Array(await buf()), { type: 'array' });
        const f = el('iframe', { sandbox: '', style: frameStyle });
        const tabs = el('div', { class: 'chips', style: 'padding:10px 16px;align-self:stretch;background:var(--surface);border-bottom:1px solid var(--line)' });
        const sheet = n => {
          const ws = wb.Sheets[n];
          const rg = XLSX.utils.decode_range(ws['!ref'] || 'A1');
          const total = rg.e.r + 1;
          rg.e.r = Math.min(rg.e.r, 999);
          ws['!ref'] = XLSX.utils.encode_range(rg);
          f.srcdoc = DOC_CSS + XLSX.utils.sheet_to_html(ws) + (total > 1000 ? `<p>Menampilkan 1000 baris pertama dari ${total}.</p>` : '');
          tabs.replaceChildren(...wb.SheetNames.map(x => el('button', { class: 'chip' + (x === n ? ' on' : ''), onclick: () => sheet(x) }, x)));
        };
        show(tabs, f);
        sheet(wb.SheetNames[0]);
      } else {
        show(el('div', { style: 'padding:32px;text-align:center' },
          el('p', {}, 'Format .' + (ext || '?') + ' belum bisa dipratinjau di browser (misalnya .doc, .ppt, .pptx, zip).'),
          el('a', { class: 'btn primary', style: 'margin-top:12px', href: url + '?download=1' }, 'Unduh file')));
      }
    } catch (e) {
      console.error('Preview gagal:', e);
      show(el('div', { class: 'dn', style: 'padding:32px;text-align:center' },
        el('p', {}, 'Preview gagal: ' + e.message),
        el('a', { class: 'btn', style: 'margin-top:12px', href: url + '?download=1' }, 'Unduh file')));
    }
  };
})();