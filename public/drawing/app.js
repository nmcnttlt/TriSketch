(() => {
  'use strict';

  const canvas = document.getElementById('drawingCanvas');
  const previewCanvas = document.getElementById('previewCanvas');
  const spotlightCanvas = document.getElementById('spotlightCanvas');
  const frame = document.getElementById('canvasFrame');
  const baseCtx = canvas.getContext('2d', { willReadFrequently: true });
  const previewCtx = previewCanvas.getContext('2d');

  const toolButtons = [...document.querySelectorAll('[data-tool]')];
  const colorButtons = [...document.querySelectorAll('[data-color]')];
  const customColor = document.getElementById('customColor');
  const currentColorSwatch = document.getElementById('currentColorSwatch');
  const currentColorValue = document.getElementById('currentColorValue');
  const brushSizeInput = document.getElementById('brushSize');
  const eraserSizeInput = document.getElementById('eraserSize');
  const brushSizeValue = document.getElementById('brushSizeValue');
  const eraserSizeValue = document.getElementById('eraserSizeValue');
  const clearButton = document.getElementById('clearButton');
  const undoButton = document.getElementById('undoButton');
  const redoButton = document.getElementById('redoButton');
  const toolHint = document.getElementById('toolHint');
  const emptyHint = document.getElementById('emptyHint');
  const toast = document.getElementById('toast');

  let logicalWidth = 0;
  let logicalHeight = 0;
  let pixelRatio = 1;
  let activeTool = 'brush';
  let currentColor = '#1f2937';
  let brushSize = Number(brushSizeInput.value);
  let eraserSize = Number(eraserSizeInput.value);
  let strokes = [];
  const knownStrokeIds = new Set();
  let undone = [];
  let activeStroke = null;
  let activePointerId = null;
  let sentPointCount = 0;
  const remoteActive = new Map();
  let toastHandle = null;

  // Đèn pin của chế độ Khó (logic nằm trong spotlight.js, ở đây chỉ nối vào canvas).
  // Chế độ Vẽ nối tiếp: dải tham chiếu (đáy bức vẽ của người trước) hiện ở mép trên, chỉ xem.
  // { ratio, from, strokes } — strokes ở hệ toạ độ của phần trước; `from` = 1 − ratio.
  let seqStrip = null;
  // Gợi ý cho người vẽ: đường nét đứt đánh dấu dải đáy mà NGƯỜI SAU sẽ nhìn thấy (null = không hiện).
  let seqNextHint = null;

  // Chế độ Vẽ chồng lớp: các lớp ĐÃ HOÀN THÀNH của người trước, vẽ bên dưới nét của người đang vẽ.
  // null = tắt (chế độ 1–2 chạy y như cũ). Mỗi lớp = { playerId, playerName, strokes }.
  // Tẩy của một lớp chỉ xoá trong CHÍNH lớp đó (destination-out trên bitmap riêng) nên không bao giờ
  // đục thủng các lớp bên dưới; `layeredBaseCanvas` là bitmap đã ghép sẵn các lớp để vẽ lại nhanh.
  let layeredBase = null;
  let layeredBaseCanvas = null;
  let layeredRepaintQueued = false;
  let layeredOwnBitmap = null; // bitmap dùng lại cho lớp của người đang vẽ (tránh cấp phát mỗi nét)

  let pendingSpotlight = null;
  const spotlight = window.DrawingSpotlight.createSpotlight({
    canvas: spotlightCanvas,
    getMetrics: () => ({ width: logicalWidth, height: logicalHeight, ratio: pixelRatio }),
  });

  // Màn hình cảm ứng: đổi lời hướng dẫn "kéo chuột" thành "kéo ngón tay".
  const coarsePointer = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
  const toolCopy = {
    brush: { hint: coarsePointer ? 'Chạm và kéo ngón tay để vẽ.' : 'Nhấn giữ và kéo chuột để vẽ.' },
    eraser: { hint: 'Kéo qua phần muốn xóa. Kích thước tẩy được chỉnh riêng.' },
    eyedropper: { hint: coarsePointer ? 'Chạm lên nét vẽ trên Canvas để lấy màu đó.' : 'Nhấn lên nét vẽ trên Canvas để lấy màu đó.' },
  };
  if (coarsePointer) {
    const sub = document.querySelector('#emptyHint small');
    if (sub) sub.textContent = 'Chọn bút rồi chạm và kéo ngón tay';
  }

  function makeId() {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
      return globalThis.crypto.randomUUID();
    }
    return `stroke-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
  }

  function cloneStroke(stroke) {
    return {
      id: stroke.id,
      tool: stroke.tool,
      color: stroke.color,
      size: stroke.size,
      points: stroke.points.map(point => ({ x: point.x, y: point.y })),
    };
  }

  function showToast(message) {
    toast.textContent = message;
    toast.classList.add('show');
    if (toastHandle) clearTimeout(toastHandle);
    toastHandle = setTimeout(() => toast.classList.remove('show'), 1900);
  }

  function updateCanvasInfo() {
    emptyHint.classList.toggle('hidden', strokes.length > 0 || Boolean(activeStroke) || layeredHasContent());
    updateHistoryButtons();
  }

  function updateHistoryButtons() {
    if (undoButton) undoButton.disabled = strokes.length === 0 && !activeStroke;
    if (redoButton) redoButton.disabled = undone.length === 0;
  }

  function setContextScale(context) {
    context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    context.lineCap = 'round';
    context.lineJoin = 'round';
  }

  function pointToCanvas(point) {
    return { x: point.x * logicalWidth, y: point.y * logicalHeight };
  }

  /**
   * Vẽ một nét lên context. Khi có dải tham chiếu (chế độ nối tiếp), nét của người chơi
   * bị cắt: chỉ hiện phía dưới đường phân cách — phần dải phía trên là của người trước.
   */
  function renderStroke(context, stroke) {
    if (layeredBase && stroke && stroke.tool === 'eraser') {
      // Tẩy ở chế độ chồng lớp: xem trước = vệt mờ; nét thật được ghép lại bằng paintBase() (destination-out).
      if (context === previewCtx) drawStroke(context, { ...stroke, color: 'rgba(100, 116, 139, 0.4)' });
      else scheduleLayeredRepaint();
      return;
    }
    if (!seqStrip) { drawStroke(context, stroke); return; }
    context.save();
    context.beginPath();
    context.rect(0, seqStrip.ratio * logicalHeight, logicalWidth, logicalHeight);
    context.clip();
    drawStroke(context, stroke);
    context.restore();
  }

  function drawStroke(context, stroke) {
    if (!stroke || !Array.isArray(stroke.points) || stroke.points.length === 0) return;
    const points = stroke.points.map(pointToCanvas);
    const lineWidth = Math.max(0.75, (Number(stroke.size) || 0.006) * logicalWidth);

    context.save();
    context.lineCap = 'round';
    context.lineJoin = 'round';
    context.lineWidth = lineWidth;
    context.strokeStyle = stroke.color || '#1f2937';
    context.fillStyle = stroke.color || '#1f2937';

    if (points.length === 1) {
      context.beginPath();
      context.arc(points[0].x, points[0].y, lineWidth / 2, 0, Math.PI * 2);
      context.fill();
      context.restore();
      return;
    }

    context.beginPath();
    context.moveTo(points[0].x, points[0].y);
    for (let i = 1; i < points.length - 1; i += 1) {
      const current = points[i];
      const next = points[i + 1];
      const midX = (current.x + next.x) / 2;
      const midY = (current.y + next.y) / 2;
      context.quadraticCurveTo(current.x, current.y, midX, midY);
    }
    const last = points[points.length - 1];
    context.lineTo(last.x, last.y);
    context.stroke();
    context.restore();
  }

  /** Vẽ thêm các điểm mới của nét (dùng cho đồng bộ trực tiếp). */
  function renderStrokeTail(context, stroke, fromIndex) {
    if (layeredBase && stroke && stroke.tool === 'eraser') { scheduleLayeredRepaint(); return; }
    if (!seqStrip) { drawStrokeTail(context, stroke, fromIndex); return; }
    context.save();
    context.beginPath();
    context.rect(0, seqStrip.ratio * logicalHeight, logicalWidth, logicalHeight);
    context.clip();
    drawStrokeTail(context, stroke, fromIndex);
    context.restore();
  }

  function drawStrokeTail(context, stroke, fromIndex) {
    const pts = stroke.points;
    if (!Array.isArray(pts) || pts.length === 0) return;
    if (fromIndex <= 0) return drawStroke(context, stroke);
    const start = Math.max(0, fromIndex - 1);
    const lineWidth = Math.max(0.75, (Number(stroke.size) || 0.006) * logicalWidth);
    context.save();
    context.lineCap = 'round';
    context.lineJoin = 'round';
    context.lineWidth = lineWidth;
    context.strokeStyle = stroke.color || '#1f2937';
    context.fillStyle = stroke.color || '#1f2937';
    const a = pointToCanvas(pts[start]);
    context.beginPath();
    context.moveTo(a.x, a.y);
    for (let i = start + 1; i < pts.length; i += 1) {
      const p = pointToCanvas(pts[i]);
      context.lineTo(p.x, p.y);
    }
    context.stroke();
    if (pts.length === start + 1) {
      context.beginPath();
      context.arc(a.x, a.y, lineWidth / 2, 0, Math.PI * 2);
      context.fill();
    }
    context.restore();
  }

  // ---- Chế độ Vẽ chồng lớp: ghép các lớp bằng bitmap riêng cho từng lớp ----
  function makeLayerBitmap() {
    const bitmap = document.createElement('canvas');
    bitmap.width = canvas.width;
    bitmap.height = canvas.height;
    return bitmap;
  }

  /**
   * Bitmap dùng lại: chỉ đổi kích thước khi cần (đổi kích thước cũng xoá sạch nội dung). Mỗi canvas phụ ở màn hình
   * 3x DPR tốn vài MB; Safari trên iPhone giới hạn tổng bộ nhớ canvas và giải phóng rất chậm, nên không cấp phát
   * bitmap mới ở mỗi lần dựng lại.
   */
  function ensureBitmap(bitmap) {
    if (!bitmap) return makeLayerBitmap();
    if (bitmap.width !== canvas.width) bitmap.width = canvas.width;
    if (bitmap.height !== canvas.height) bitmap.height = canvas.height;
    return bitmap;
  }
  /** Trả bộ nhớ của canvas về 0 ngay (không chờ GC). */
  function releaseBitmap(bitmap) {
    if (bitmap) { bitmap.width = 0; bitmap.height = 0; }
    return null;
  }

  /** Vẽ các nét của MỘT lớp lên bitmap trong suốt: cọ vẽ bình thường, tẩy xoá (destination-out) chỉ trong lớp này. */
  function paintLayerStrokes(ctx, list) {
    setContextScale(ctx);
    for (const stroke of list) {
      if (!stroke) continue;
      ctx.globalCompositeOperation = stroke.tool === 'eraser' ? 'destination-out' : 'source-over';
      drawStroke(ctx, stroke);
    }
    ctx.globalCompositeOperation = 'source-over';
  }

  function rebuildLayeredBase() {
    if (!layeredBase || !layeredBase.length || !canvas.width || !canvas.height) {
      layeredBaseCanvas = releaseBitmap(layeredBaseCanvas);
      return;
    }
    const merged = ensureBitmap(layeredBaseCanvas);
    const scratch = makeLayerBitmap();
    const mergedCtx = merged.getContext('2d');
    const scratchCtx = scratch.getContext('2d');
    mergedCtx.setTransform(1, 0, 0, 1, 0, 0);
    mergedCtx.clearRect(0, 0, merged.width, merged.height);
    for (const layer of layeredBase) {
      scratchCtx.setTransform(1, 0, 0, 1, 0, 0);
      scratchCtx.clearRect(0, 0, scratch.width, scratch.height);
      paintLayerStrokes(scratchCtx, layer.strokes);
      mergedCtx.drawImage(scratch, 0, 0);
    }
    releaseBitmap(scratch); // chỉ cần trong lúc ghép
    layeredBaseCanvas = merged;
  }

  /** Nền trắng đã có sẵn: vẽ các lớp trước, rồi lớp của người đang vẽ (strokes) lên trên cùng. */
  function paintLayered() {
    baseCtx.save();
    baseCtx.setTransform(1, 0, 0, 1, 0, 0);
    if (layeredBaseCanvas) baseCtx.drawImage(layeredBaseCanvas, 0, 0);
    if (strokes.length) {
      if (!layeredOwnBitmap || layeredOwnBitmap.width !== canvas.width || layeredOwnBitmap.height !== canvas.height) {
        layeredOwnBitmap = makeLayerBitmap();
      }
      const ownCtx = layeredOwnBitmap.getContext('2d');
      ownCtx.setTransform(1, 0, 0, 1, 0, 0);
      ownCtx.clearRect(0, 0, layeredOwnBitmap.width, layeredOwnBitmap.height);
      paintLayerStrokes(ownCtx, strokes);
      baseCtx.drawImage(layeredOwnBitmap, 0, 0);
    }
    baseCtx.restore();
  }

  /** Nhiều nét tẩy từ xa đến liên tục → gộp thành một lần ghép lại mỗi khung hình. */
  function scheduleLayeredRepaint() {
    if (layeredRepaintQueued) return;
    layeredRepaintQueued = true;
    requestAnimationFrame(() => {
      layeredRepaintQueued = false;
      if (layeredBase) paintBase();
    });
  }

  function layeredHasContent() {
    return Boolean(layeredBase) && layeredBase.some(layer => layer.strokes.length > 0);
  }

  function paintBase() {
    if (!logicalWidth || !logicalHeight) return;
    setContextScale(baseCtx);
    baseCtx.clearRect(0, 0, logicalWidth, logicalHeight);
    baseCtx.fillStyle = '#ffffff';
    baseCtx.fillRect(0, 0, logicalWidth, logicalHeight);
    if (layeredBase) { paintLayered(); return; }
    if (seqStrip) paintStrip(baseCtx);
    for (const stroke of strokes) renderStroke(baseCtx, stroke);
    if (seqStrip) paintStripDivider(baseCtx);
    if (seqNextHint) paintNextHint(baseCtx);
  }

  /** Đường nét đứt mờ ở 1 − ratio: phần bên dưới là dải người sau sẽ nhìn thấy để vẽ nối tiếp. */
  function paintNextHint(context) {
    const y = (1 - seqNextHint) * logicalHeight;
    context.save();
    context.setLineDash([4, 7]);
    context.lineWidth = 1.5;
    context.strokeStyle = 'rgba(245, 158, 11, 0.85)';
    context.beginPath();
    context.moveTo(0, y);
    context.lineTo(logicalWidth, y);
    context.stroke();
    context.setLineDash([]);
    const label = 'Người sau chỉ thấy dải này ↓';
    context.font = '700 11px system-ui, sans-serif';
    const w = context.measureText(label).width + 14;
    context.fillStyle = 'rgba(255, 251, 235, 0.92)';
    context.fillRect(8, y - 24, w, 20);
    context.fillStyle = 'rgba(146, 64, 14, 0.95)';
    context.textBaseline = 'middle';
    context.fillText(label, 15, y - 14);
    context.restore();
  }

  /** Dải đáy của người trước: dịch lên để mép đáy của họ trùng mép trên canvas này. */
  function paintStrip(context) {
    const stripHeight = seqStrip.ratio * logicalHeight;
    context.save();
    context.beginPath();
    context.rect(0, 0, logicalWidth, stripHeight);
    context.clip();
    context.translate(0, -seqStrip.from * logicalHeight);
    for (const stroke of seqStrip.strokes) drawStroke(context, stroke);
    context.restore();
  }

  /** Đường phân cách nét đứt + nhãn: báo rõ đâu là dải chỉ xem, đâu là vùng của mình. */
  function paintStripDivider(context) {
    const stripHeight = seqStrip.ratio * logicalHeight;
    context.save();
    context.fillStyle = 'rgba(79, 70, 229, 0.06)';
    context.fillRect(0, 0, logicalWidth, stripHeight);
    context.setLineDash([9, 6]);
    context.lineWidth = 2;
    context.strokeStyle = 'rgba(79, 70, 229, 0.8)';
    context.beginPath();
    context.moveTo(0, stripHeight);
    context.lineTo(logicalWidth, stripHeight);
    context.stroke();
    context.setLineDash([]);
    const label = 'Dải tham chiếu — chỉ xem';
    context.font = '700 11px system-ui, sans-serif';
    const w = context.measureText(label).width + 14;
    context.fillStyle = 'rgba(255, 255, 255, 0.88)';
    context.fillRect(8, 8, w, 20);
    context.fillStyle = 'rgba(55, 48, 163, 0.95)';
    context.textBaseline = 'middle';
    context.fillText(label, 15, 18);
    context.restore();
  }

  function paintPreview() {
    if (!logicalWidth || !logicalHeight) return;
    setContextScale(previewCtx);
    previewCtx.clearRect(0, 0, logicalWidth, logicalHeight);
    if (activeStroke) renderStroke(previewCtx, activeStroke);
  }

  function resizeCanvases() {
    const rect = previewCanvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;

    logicalWidth = rect.width;
    logicalHeight = rect.height;
    pixelRatio = Math.max(1, window.devicePixelRatio || 1);

    const backingWidth = Math.max(1, Math.round(logicalWidth * pixelRatio));
    const backingHeight = Math.max(1, Math.round(logicalHeight * pixelRatio));
    let resized = false;
    for (const target of [canvas, previewCanvas, spotlightCanvas]) {
      if (target.width !== backingWidth || target.height !== backingHeight) {
        target.width = backingWidth;
        target.height = backingHeight;
        resized = true;
      }
    }
    // Bitmap các lớp trước chỉ phụ thuộc kích thước: ResizeObserver hay bắn liên tục trên điện thoại (thanh địa chỉ
    // co giãn, bàn phím, xoay màn hình) — không ghép lại mười lớp nét mỗi lần nếu kích thước không đổi.
    if (resized || (layeredBase && layeredBase.length && !layeredBaseCanvas)) rebuildLayeredBase();
    paintBase();
    paintPreview();
    spotlight.resize(); // đổi kích thước backing xoá nội dung → vẽ lại lớp đèn pin
    if (pendingSpotlight) {
      const pending = pendingSpotlight;
      pendingSpotlight = null;
      window.drawingTool.setSpotlightPosition(pending.x, pending.y, pending.options);
    }
    updateCanvasInfo();
  }

  // Hình chữ nhật của canvas được lưu lại trong lúc kéo một nét: getBoundingClientRect mỗi sự kiện (cảm ứng gộp
  // hàng chục điểm / khung hình) ép trình duyệt tính lại layout liên tục.
  let strokeRect = null;
  function normalizedPoint(event) {
    const rect = strokeRect || previewCanvas.getBoundingClientRect();
    return {
      x: Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
      y: Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)),
    };
  }

  function isFarEnough(a, b) {
    const dx = (a.x - b.x) * logicalWidth;
    const dy = (a.y - b.y) * logicalHeight;
    return Math.hypot(dx, dy) >= 0.4;
  }

  function setTool(tool) {
    if (!toolCopy[tool]) return;
    activeTool = tool;
    for (const button of toolButtons) {
      const selected = button.dataset.tool === tool;
      button.classList.toggle('active', selected);
      button.setAttribute('aria-pressed', String(selected));
    }
    frame.dataset.tool = tool;
    toolHint.textContent = toolCopy[tool].hint;
  }

  function setColor(color) {
    currentColor = color.toLowerCase();
    currentColorSwatch.style.background = currentColor;
    currentColorValue.textContent = currentColor.toUpperCase();
    customColor.value = currentColor;
    for (const button of colorButtons) {
      const selected = button.dataset.color.toLowerCase() === currentColor;
      button.classList.toggle('selected', selected);
      button.setAttribute('aria-pressed', String(selected));
    }
  }

  function updateSizeLabels() {
    brushSizeValue.textContent = `${brushSize} px`;
    eraserSizeValue.textContent = `${eraserSize} px`;
  }

  function pickColor(event) {
    const rect = canvas.getBoundingClientRect();
    const xCss = Math.min(rect.width - 1, Math.max(0, event.clientX - rect.left));
    const yCss = Math.min(rect.height - 1, Math.max(0, event.clientY - rect.top));
    const px = Math.min(canvas.width - 1, Math.max(0, Math.floor(xCss * canvas.width / rect.width)));
    const py = Math.min(canvas.height - 1, Math.max(0, Math.floor(yCss * canvas.height / rect.height)));
    try {
      const rgba = baseCtx.getImageData(px, py, 1, 1).data;
      const hex = [rgba[0], rgba[1], rgba[2]].map(value => value.toString(16).padStart(2, '0')).join('');
      setColor(`#${hex}`);
      setTool('brush');
      showToast(`Đã lấy màu #${hex.toUpperCase()}`);
    } catch (error) {
      console.error('Không thể lấy màu từ Canvas:', error);
      showToast('Không thể lấy màu ở vị trí này.');
    }
  }

  function emitStrokeStart(stroke) {
    window.dispatchEvent(new CustomEvent('drawing:stroke-start', { detail: cloneStroke(stroke) }));
  }
  function emitStrokePoints(id, points) {
    if (!points.length) return;
    window.dispatchEvent(new CustomEvent('drawing:stroke-points', {
      detail: { id, points: points.map(p => ({ x: p.x, y: p.y })) },
    }));
  }
  function emitStrokeEnd(id) {
    window.dispatchEvent(new CustomEvent('drawing:stroke-end', { detail: { id } }));
  }

  // Con trỏ của người vẽ → trang cha gửi lên server → người đoán dùng làm tâm đèn pin (chế độ Khó).
  // Throttle ~30 gói/giây; null = con trỏ rời canvas / nhấc ngón tay.
  let lastCursorSentAt = 0;
  function emitCursor(point) {
    window.dispatchEvent(new CustomEvent('drawing:cursor', { detail: point ? { x: point.x, y: point.y } : { x: null, y: null } }));
  }
  previewCanvas.addEventListener('pointermove', event => {
    const now = performance.now();
    if (now - lastCursorSentAt < 33) return;
    lastCursorSentAt = now;
    emitCursor(normalizedPoint(event));
  });
  previewCanvas.addEventListener('pointerleave', () => { lastCursorSentAt = 0; emitCursor(null); });
  previewCanvas.addEventListener('pointerup', event => {
    if (event.pointerType !== 'mouse') { lastCursorSentAt = 0; emitCursor(null); } // nhấc ngón tay
  });

  function startStroke(event) {
    if (event.button !== undefined && event.button !== 0) return;
    if (activeTool === 'eyedropper') {
      pickColor(event);
      return;
    }
    if (event.isPrimary === false) return; // ngón tay thứ hai / lòng bàn tay không mở nét mới
    if (!logicalWidth || !logicalHeight || activeStroke) return;

    event.preventDefault();
    strokeRect = previewCanvas.getBoundingClientRect();
    activePointerId = event.pointerId;
    previewCanvas.setPointerCapture?.(event.pointerId);
    const isEraser = activeTool === 'eraser';
    const chosenSize = isEraser ? eraserSize : brushSize;
    activeStroke = {
      id: makeId(),
      tool: isEraser ? 'eraser' : 'brush',
      color: isEraser ? '#ffffff' : currentColor,
      size: chosenSize / logicalWidth,
      points: [normalizedPoint(event)],
    };
    sentPointCount = 1;
    emitStrokeStart(activeStroke);
    paintPreview();
    emptyHint.classList.add('hidden');
    updateHistoryButtons();
  }

  function moveStroke(event) {
    if (!activeStroke || event.pointerId !== activePointerId) return;
    event.preventDefault();
    const incoming = typeof event.getCoalescedEvents === 'function' ? event.getCoalescedEvents() : [event];
    const events = incoming && incoming.length ? incoming : [event];
    const fresh = [];
    for (const item of events) {
      const point = normalizedPoint(item);
      const last = activeStroke.points[activeStroke.points.length - 1];
      if (isFarEnough(point, last)) {
        activeStroke.points.push(point);
        fresh.push(point);
      }
    }
    if (fresh.length) {
      // Đồng bộ NGAY trong lúc kéo, không chờ thả chuột.
      emitStrokePoints(activeStroke.id, fresh);
      sentPointCount = activeStroke.points.length;
      paintPreview();
    }
  }

  function finishStroke(event) {
    if (!activeStroke || (event && event.pointerId !== undefined && event.pointerId !== activePointerId)) return;
    // Chỉ pointerup mới có toạ độ đáng tin: pointercancel / lostpointercapture có thể mang toạ độ (0,0) trên vài trình duyệt.
    if (event && event.type === 'pointerup' && Number.isFinite(event.clientX) && Number.isFinite(event.clientY)) {
      const finalPoint = normalizedPoint(event);
      const last = activeStroke.points[activeStroke.points.length - 1];
      if (last && isFarEnough(finalPoint, last)) {
        activeStroke.points.push(finalPoint);
        emitStrokePoints(activeStroke.id, [finalPoint]);
      }
    }

    const completed = activeStroke;
    activeStroke = null;
    activePointerId = null;
    strokeRect = null;
    if (completed.points.length > 0 && !knownStrokeIds.has(completed.id)) {
      strokes.push(completed);
      knownStrokeIds.add(completed.id);
      undone = [];
      paintBase();
      paintPreview();
      updateCanvasInfo();
      emitStrokeEnd(completed.id);
    } else {
      paintPreview();
    }
  }

  function undo() {
    if (activeStroke) finishStroke();
    const stroke = strokes.pop();
    if (!stroke) {
      showToast('Không còn nét nào để hoàn tác.');
      return;
    }
    undone.push(stroke);
    knownStrokeIds.delete(stroke.id);
    remoteActive.delete(stroke.id);
    paintBase();
    paintPreview();
    updateCanvasInfo();
    window.dispatchEvent(new CustomEvent('drawing:undo', { detail: { id: stroke.id } }));
  }

  function redo() {
    const stroke = undone.pop();
    if (!stroke) {
      showToast('Không còn nét nào để làm lại.');
      return;
    }
    strokes.push(stroke);
    knownStrokeIds.add(stroke.id);
    paintBase();
    paintPreview();
    updateCanvasInfo();
    window.dispatchEvent(new CustomEvent('drawing:redo', { detail: { stroke: cloneStroke(stroke) } }));
  }

  function resetCanvas() {
    activeStroke = null;
    activePointerId = null;
    strokeRect = null;
    strokes = [];
    undone = [];
    knownStrokeIds.clear();
    remoteActive.clear();
    paintBase();
    paintPreview();
    updateCanvasInfo();
  }

  function clearCanvas(broadcast) {
    resetCanvas();
    if (broadcast) {
      window.dispatchEvent(new CustomEvent('drawing:clear', { detail: { at: Date.now() } }));
    }
  }

  function applyRemoteStroke(stroke) {
    if (!stroke || typeof stroke !== 'object' || !Array.isArray(stroke.points) || stroke.points.length === 0) return false;
    if (stroke.id && knownStrokeIds.has(stroke.id)) return false;
    const safePoints = stroke.points
      .filter(point => point && Number.isFinite(point.x) && Number.isFinite(point.y))
      .map(point => ({ x: Math.min(1, Math.max(0, point.x)), y: Math.min(1, Math.max(0, point.y)) }));
    if (!safePoints.length) return false;

    const safeStroke = {
      id: typeof stroke.id === 'string' ? stroke.id : makeId(),
      tool: stroke.tool === 'eraser' ? 'eraser' : 'brush',
      color: typeof stroke.color === 'string' && /^#[0-9a-f]{6}$/i.test(stroke.color) ? stroke.color : '#1f2937',
      size: Number.isFinite(stroke.size) && stroke.size > 0 ? Math.min(0.5, stroke.size) : 0.006,
      points: safePoints,
    };
    if (knownStrokeIds.has(safeStroke.id)) return false;
    strokes.push(safeStroke);
    knownStrokeIds.add(safeStroke.id);
    renderStroke(baseCtx, safeStroke);
    updateCanvasInfo();
    return true;
  }

  /** Bắt đầu nét từ xa: thêm vào danh sách và vẽ ngay điểm đầu. */
  function beginRemoteStroke(stroke) {
    if (!stroke || typeof stroke !== 'object' || !Array.isArray(stroke.points) || stroke.points.length === 0) return false;
    if (knownStrokeIds.has(stroke.id)) return false;
    const safe = {
      id: typeof stroke.id === 'string' ? stroke.id : makeId(),
      tool: stroke.tool === 'eraser' ? 'eraser' : 'brush',
      color: typeof stroke.color === 'string' && /^#[0-9a-f]{6}$/i.test(stroke.color) ? stroke.color : '#1f2937',
      size: Number.isFinite(stroke.size) && stroke.size > 0 ? Math.min(0.5, stroke.size) : 0.006,
      points: [{ x: stroke.points[0].x, y: stroke.points[0].y }],
    };
    strokes.push(safe);
    knownStrokeIds.add(safe.id);
    remoteActive.set(safe.id, safe);
    renderStroke(baseCtx, safe);
    updateCanvasInfo();
    return true;
  }

  function appendRemotePoints(id, points) {
    if (!Array.isArray(points) || !points.length) return false;
    const stroke = remoteActive.get(id);
    if (!stroke) return false;
    const from = stroke.points.length;
    for (const p of points) {
      if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
      stroke.points.push({ x: Math.min(1, Math.max(0, p.x)), y: Math.min(1, Math.max(0, p.y)) });
    }
    if (stroke.points.length === from) return false;
    renderStrokeTail(baseCtx, stroke, from);
    return true;
  }

  function endRemoteStroke(id) {
    remoteActive.delete(id);
  }

  function undoRemote(id) {
    const index = strokes.findIndex(s => s.id === id);
    if (index === -1) return false;
    strokes.splice(index, 1);
    knownStrokeIds.delete(id);
    remoteActive.delete(id);
    paintBase();
    updateCanvasInfo();
    return true;
  }

  function redoRemote(stroke) { return applyRemoteStroke(stroke); }

  /** Sau khi load snapshot: đăng ký nét đang vẽ dở vào remoteActive
   *  để các điểm gởi tiếp theo (draw:stroke-points) không bị bỏ trôi. */
  function activateRemoteStroke(id) {
    const stroke = knownStrokeIds.has(id) ? strokes.find(s => s.id === id) : null;
    if (!stroke) return false;
    remoteActive.set(id, stroke);
    return true;
  }

  function loadStrokes(list) {
    resetCanvas();
    for (const s of Array.isArray(list) ? list : []) applyRemoteStroke(s);
    updateCanvasInfo();
  }

  for (const button of toolButtons) {
    button.addEventListener('click', () => setTool(button.dataset.tool));
  }
  for (const button of colorButtons) {
    button.addEventListener('click', () => setColor(button.dataset.color));
  }
  customColor.addEventListener('input', event => setColor(event.target.value));
  brushSizeInput.addEventListener('input', event => {
    brushSize = Number(event.target.value);
    updateSizeLabels();
  });
  eraserSizeInput.addEventListener('input', event => {
    eraserSize = Number(event.target.value);
    updateSizeLabels();
  });
  // Giữ lâu trên màn hình cảm ứng mở menu ngữ cảnh / phóng to — làm đứt nét đang vẽ.
  previewCanvas.addEventListener('contextmenu', event => event.preventDefault());

  // Chế độ chồng lớp: "Xóa toàn bộ" không hoàn tác được (server cũng xoá nháp) và rất dễ chạm nhầm trên điện thoại
  // → cần bấm hai lần trong 3 giây. Các chế độ khác giữ nguyên hành vi cũ.
  const clearLabel = clearButton.querySelector('span');
  const clearLabelDefault = clearLabel ? clearLabel.textContent : '';
  let clearArmedUntil = 0;
  let clearArmTimer = 0;
  function disarmClear() {
    clearArmedUntil = 0;
    clearTimeout(clearArmTimer);
    if (clearLabel) clearLabel.textContent = clearLabelDefault;
  }
  clearButton.addEventListener('click', () => {
    if (layeredBase && strokes.length) {
      const now = performance.now();
      if (now > clearArmedUntil) {
        clearArmedUntil = now + 3000;
        if (clearLabel) clearLabel.textContent = 'Bấm lần nữa để xóa';
        clearTimeout(clearArmTimer);
        clearArmTimer = setTimeout(disarmClear, 3000);
        return;
      }
    }
    disarmClear();
    clearCanvas(true);
    showToast('Đã xóa toàn bộ Canvas');
  });
  undoButton.addEventListener('click', undo);
  redoButton.addEventListener('click', redo);

  previewCanvas.addEventListener('pointerdown', startStroke);
  previewCanvas.addEventListener('pointermove', moveStroke);
  previewCanvas.addEventListener('pointerup', finishStroke);
  previewCanvas.addEventListener('pointercancel', finishStroke);
  previewCanvas.addEventListener('lostpointercapture', event => {
    if (activeStroke && event.pointerId === activePointerId) finishStroke();
  });

  window.addEventListener('keydown', event => {
    const target = event.target;
    const typing = target instanceof HTMLElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);
    if ((event.ctrlKey || event.metaKey) && !typing) {
      const key = event.key.toLowerCase();
      if (key === 'z' && !event.shiftKey) { event.preventDefault(); undo(); return; }
      if (key === 'y' || (key === 'z' && event.shiftKey)) { event.preventDefault(); redo(); return; }
    }
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (typing) return;
    const key = event.key.toLowerCase();
    if (key === 'b') setTool('brush');
    if (key === 'e') setTool('eraser');
    if (key === 'i') setTool('eyedropper');
  });

  if (typeof ResizeObserver !== 'undefined') {
    const resizeObserver = new ResizeObserver(resizeCanvases);
    resizeObserver.observe(frame);
  } else {
    window.addEventListener('resize', resizeCanvases);
  }

  // API cho game: nhận nét từ server mà không phát lại event, tránh vòng lặp.
  window.drawingTool = Object.freeze({
    applyStroke: applyRemoteStroke,
    beginRemoteStroke,
    appendRemotePoints,
    endRemoteStroke,
    activateRemoteStroke,
    undoRemote,
    redoRemote,
    loadStrokes,
    clear(options = {}) { clearCanvas(Boolean(options.broadcast)); },
    getStrokes() { return strokes.map(cloneStroke); },
    getCanvas() { return canvas; },

    // ---- Chế độ Khó (đèn pin) — trang cha gọi các hàm này; chỉ dùng cho NGƯỜI ĐOÁN ----
    /**
     * Bật/tắt chế độ đèn pin. Bật: canvas gần như tối đen, chỉ vùng quanh con trỏ sáng.
     * Tắt: lớp tối mờ dần (hoặc ẩn ngay với { immediate: true }) và hiện toàn bộ canvas.
     * Người vẽ KHÔNG BAO GIỜ được bật — trang cha quyết định theo vai trò do server cấp.
     */
    setHardMode(enabled, options = {}) { spotlight.setEnabled(Boolean(enabled), options); },
    isHardMode() { return spotlight.isEnabled(); },
    /**
     * Cập nhật tâm đèn pin (trang cha truyền VỊ TRÍ CON TRỎ CỦA NGƯỜI VẼ nhận từ server). Mặc định (clientX, clientY) là toạ độ viewport CỦA IFRAME này
     * (trang cha lấy clientX - iframeRect.left). Với { normalized: true } là toạ độ 0..1 trên canvas.
     * Tuỳ chọn { radius } (px) để đổi bán kính vùng sáng, ví dụ lớn hơn cho cảm ứng.
     */
    setSpotlightPosition(x, y, options = {}) {
      if (!logicalWidth || !logicalHeight) {
        // Canvas chưa đo kích thước (vd. vừa khôi phục phiên khi trang còn ẩn): nhớ lại, áp dụng khi đo xong.
        pendingSpotlight = { x, y, options };
        return;
      }
      pendingSpotlight = null;
      let cx;
      let cy;
      if (options.normalized) {
        cx = x * logicalWidth;
        cy = y * logicalHeight;
      } else {
        const rect = previewCanvas.getBoundingClientRect();
        cx = x - rect.left;
        cy = y - rect.top;
      }
      // Ngoài canvas thì coi như con trỏ đã rời đi.
      if (cx < 0 || cy < 0 || cx > logicalWidth || cy > logicalHeight) { spotlight.hide(); return; }
      spotlight.setPosition(cx, cy, { radius: options.radius });
    },
    /** Con trỏ rời canvas / nhấc ngón tay: canvas trở lại gần như tối đen. */
    hideSpotlight() { spotlight.hide(); },
    getSpotlightState() { return spotlight.getState(); },

    // ---- Chế độ Vẽ nối tiếp: dải tham chiếu ----
    /**
     * Hiện dải đáy của người trước ở mép trên canvas (chỉ xem). Nét của người chơi bị cắt để
     * chỉ hiện phía dưới đường phân cách. strip = { ratio, from, strokes } từ server; null để tắt.
     * Không đụng tới danh sách nét của người chơi (clear() / loadStrokes() vẫn hoạt động bình thường).
     */
    setSequentialStrip(strip) {
      if (strip && Array.isArray(strip.strokes) && Number.isFinite(strip.ratio) && strip.ratio > 0 && strip.ratio < 0.6) {
        seqStrip = {
          ratio: strip.ratio,
          from: Number.isFinite(strip.from) ? strip.from : 1 - strip.ratio,
          strokes: strip.strokes,
        };
      } else {
        seqStrip = null;
      }
      paintBase();
      paintPreview();
    },
    hasSequentialStrip() { return seqStrip !== null; },
    /** Hiện / ẩn đường gợi ý "dải người sau sẽ thấy". ratio = tỉ lệ dải (vd. 0.18) hoặc null. */
    setSequentialNextHint(ratio) {
      seqNextHint = Number.isFinite(ratio) && ratio > 0 && ratio < 0.6 ? ratio : null;
      paintBase();
      paintPreview();
    },
    // ---- Chế độ Vẽ chồng lớp ----
    /**
     * Đặt các lớp đã hoàn thành làm nền (vẽ bên dưới, chỉ xem). layers = [{ playerId, playerName, strokes }]
     * theo thứ tự từ dưới lên; null để tắt. Không đụng tới nét của người đang vẽ: clear() / loadStrokes() /
     * undo chỉ tác động lên lớp hiện tại, còn các lớp nền luôn nguyên vẹn.
     */
    setLayeredBase(layers) {
      layeredBase = Array.isArray(layers)
        ? layers.map(layer => ({
          playerId: layer && layer.playerId,
          playerName: layer && layer.playerName,
          strokes: layer && Array.isArray(layer.strokes) ? layer.strokes : [],
        }))
        : null;
      rebuildLayeredBase();
      if (!layeredBase) layeredOwnBitmap = releaseBitmap(layeredOwnBitmap);
      paintBase();
      paintPreview();
      updateCanvasInfo();
    },
    hasLayeredBase() { return layeredBase !== null; },
    getLayeredBaseCount() { return layeredBase ? layeredBase.length : 0; },
    /** Đổi toạ độ viewport của iframe → toạ độ chuẩn hoá 0..1 trên canvas (null nếu nằm ngoài canvas). */
    clientToNormalized(clientX, clientY) {
      const rect = previewCanvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return null;
      const x = (clientX - rect.left) / rect.width;
      const y = (clientY - rect.top) / rect.height;
      return x < 0 || x > 1 || y < 0 || y > 1 ? null : { x, y };
    },
  });

  setColor(currentColor);
  setTool('brush');
  updateSizeLabels();
  resizeCanvases();
})();
