class CropManager {
  constructor(canvas, paintManager) {
    this.canvas = canvas;
    this.paintManager = paintManager;
    this.backgroundZoom = 1;
    this.isPanning = false;
    this.lastPanX = 0;
    this.lastPanY = 0;
    this.lastTouchDistance = 0;

    // Bind event handlers
    this.handleBackgroundZoom = this.handleBackgroundZoom.bind(this);
    this.handleBackgroundPanStart = this.handleBackgroundPanStart.bind(this);
    this.handleBackgroundPan = this.handleBackgroundPan.bind(this);
    this.handleBackgroundPanEnd = this.handleBackgroundPanEnd.bind(this);
    this.handleTouchStart = this.handleTouchStart.bind(this);
    this.handleTouchMove = this.handleTouchMove.bind(this);
  }

  canvasContainer() {
    return (this.canvas.closest && this.canvas.closest('.canvas-container')) || this.canvas.parentNode;
  }

  isCropMode() {
    return this.canvasContainer().classList.contains('crop-mode');
  }

  exitCropMode(commit = false) {
    if (!commit && this.beforeCrop) this.paintManager.imageFit = this.beforeCrop.fit;
    this.beforeCrop = null;
    this.isPanning = false;
    this.lastTouchDistance = 0;
    this.canvas.style.cursor = '';
    this.canvasContainer().classList.remove('crop-mode');
    setCanvasTitle("");

    this.canvas.removeEventListener('wheel', this.handleBackgroundZoom);
    this.canvas.removeEventListener('mousedown', this.handleBackgroundPanStart);
    this.canvas.removeEventListener('mousemove', this.handleBackgroundPan);
    this.canvas.removeEventListener('mouseup', this.handleBackgroundPanEnd);
    this.canvas.removeEventListener('mouseleave', this.handleBackgroundPanEnd);
    this.canvas.removeEventListener('touchstart', this.handleTouchStart);
    this.canvas.removeEventListener('touchmove', this.handleTouchMove);
    this.canvas.removeEventListener('touchend', this.handleBackgroundPanEnd);
    this.canvas.removeEventListener('touchcancel', this.handleBackgroundPanEnd);
  }

  initializeCrop() {
    this.exitCropMode();
    const manager = this.paintManager;
    this.beforeCrop = { fit: manager.imageFit, photo: manager.photo,
      width: this.canvas.width, height: this.canvas.height };
    manager.imageFit = 'cover';
    manager.photo = { ...manager.photo };
    this.backgroundZoom = manager.photo.zoom || 1;
    renderPhoto(true);
    // add event listeners for zoom and pan
    this.canvas.addEventListener('wheel', this.handleBackgroundZoom);
    this.canvas.addEventListener('mousedown', this.handleBackgroundPanStart);
    this.canvas.addEventListener('mousemove', this.handleBackgroundPan);
    this.canvas.addEventListener('mouseup', this.handleBackgroundPanEnd);
    this.canvas.addEventListener('mouseleave', this.handleBackgroundPanEnd);

    // Touch events for mobile devices
    this.canvas.addEventListener('touchstart', this.handleTouchStart);
    this.canvas.addEventListener('touchmove', this.handleTouchMove);
    this.canvas.addEventListener('touchend', this.handleBackgroundPanEnd);
    this.canvas.addEventListener('touchcancel', this.handleBackgroundPanEnd);

    setCanvasTitle("拖动照片选取画面，用滚轮或双指缩放");
    this.canvasContainer().classList.add('crop-mode');
  }

  resetCrop() {
    if (!this.isCropMode()) return;
    this.backgroundZoom = 1;
    Object.assign(this.paintManager.photo, { zoom: 1, focusX: 0.5, focusY: 0.5 });
    renderPhoto(true);
  }

  cancelCrop() {
    const { photo, width, height } = this.beforeCrop;
    const resized = width !== this.canvas.width || height !== this.canvas.height ||
      photo.bounds !== this.paintManager.photo.bounds;
    // A resize reflows the layers against the current crop bounds.
    if (resized) photo.bounds = this.paintManager.photo.bounds;
    this.paintManager.photo = photo;
    this.exitCropMode();
    return resized;
  }

  finishCrop(callback) {
    if (!this.isCropMode()) return;
    this.exitCropMode(true);
    if (callback) callback();
  }

  handleTouchStart(e) {
    e.preventDefault();
    if (e.touches.length === 1) {
      this.handleBackgroundPanStart(e.touches[0]);
    } else if (e.touches.length === 2) {
      this.isPanning = false; // Stop panning when zooming
      this.lastTouchDistance = this.getTouchDistance(e.touches);
    }
  }

  handleTouchMove(e) {
    e.preventDefault();
    if (this.isPanning && e.touches.length === 1) {
      this.handleBackgroundPan(e.touches[0]);
    } else if (e.touches.length === 2) {
      const newDist = this.getTouchDistance(e.touches);
      if (this.lastTouchDistance > 0) {
        this.zoomBy(newDist / this.lastTouchDistance);
      }
      this.lastTouchDistance = newDist;
    }
  }

  handleBackgroundZoom(e) {
    // Ctrl/⌘+wheel is the browser's own page-zoom gesture; let the browser
    // handle it instead of swallowing it for crop-image zoom.
    if (e.ctrlKey || e.metaKey) return;
    e.preventDefault();
    this.zoomBy(e.deltaY > 0 ? 0.9 : 1.1);
  }

  zoomBy(factor) {
    this.backgroundZoom = Math.max(1, Math.min(5, this.backgroundZoom * factor));
    if (!this.paintManager?.photo) return;
    this.paintManager.photo.zoom = this.backgroundZoom;
    renderPhoto(true);
  }

  handleBackgroundPanStart(e) {
    this.isPanning = true;
    this.lastPanX = e.clientX;
    this.lastPanY = e.clientY;
    this.canvas.style.cursor = 'grabbing';
  }

  handleBackgroundPan(e) {
    if (this.isPanning) {
      const deltaX = e.clientX - this.lastPanX;
      const deltaY = e.clientY - this.lastPanY;
      this.lastPanX = e.clientX;
      this.lastPanY = e.clientY;
      this.panBy(deltaX, deltaY);
    }
  }

  handleBackgroundPanEnd() {
    this.isPanning = false;
    this.lastTouchDistance = 0; // Reset touch distance
    this.canvas.style.cursor = 'grab';
  }

  panBy(dx, dy) {
    const photo = this.paintManager.photo;
    const { width, height } = this.canvas;
    const { w, h } = photoPlacement(photo, 'cover', width, height);
    // Store the fraction of overflow on each edge, independent of CSS zoom.
    const clamp = value => Math.max(0, Math.min(1, value));
    if (w > width) photo.focusX = clamp((photo.focusX ?? 0.5) - dx * width / this.canvas.clientWidth / (w - width));
    if (h > height) photo.focusY = clamp((photo.focusY ?? 0.5) - dy * height / this.canvas.clientHeight / (h - height));
    renderPhoto(true);
  }

  getTouchDistance(touches) {
    const touch1 = touches[0];
    const touch2 = touches[1];
    return Math.sqrt(
      Math.pow(touch2.clientX - touch1.clientX, 2) +
      Math.pow(touch2.clientY - touch1.clientY, 2)
    );
  }

  initCropTools() {
    document.getElementById('crop-zoom-in').addEventListener('click', (e) => {
      e.preventDefault();
      this.handleBackgroundZoom({ preventDefault: () => { }, deltaY: -1 });
    });

    document.getElementById('crop-zoom-out').addEventListener('click', (e) => {
      e.preventDefault();
      this.handleBackgroundZoom({ preventDefault: () => { }, deltaY: 1 });
    });

    for (const [direction, dx, dy] of [['left', -10, 0], ['right', 10, 0], ['up', 0, -10], ['down', 0, 10]]) {
      document.getElementById('crop-move-' + direction).addEventListener('click', () => this.panBy(dx, dy));
    }
  }
}
