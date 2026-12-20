/**
 * Building3DLayer Component
 * Custom MapLibre GL 3D WebGL layer that renders simulated 3D buildings (walls + pitched roofs)
 * directly on the live map using Relative-to-Center (RTC) Mercator coordinates.
 */

import maplibregl from 'maplibre-gl';
import { METERS_PER_DEG_LAT } from '../utils/geometry.js';
import { buildBuilding3DMesh } from '../utils/buildingGeometry.js';

const MercatorCoordinate =
  maplibregl.MercatorCoordinate || (maplibregl.default && maplibregl.default.MercatorCoordinate);

const VERTEX_SHADER_SRC = `
attribute vec3 a_pos;
attribute vec4 a_color;
attribute vec3 a_overlay;

uniform mat4 u_matrix;
uniform vec4 u_overlayBoundsRel;

varying vec4 v_color;
varying vec2 v_uv;
varying float v_isRoof;

void main() {
    gl_Position = u_matrix * vec4(a_pos, 1.0);
    v_color = a_color;
    float spanLon = u_overlayBoundsRel.z - u_overlayBoundsRel.x;
    float spanLat = u_overlayBoundsRel.w - u_overlayBoundsRel.y;
    if (spanLon > 1e-9 && spanLat > 1e-9) {
        v_uv = vec2(
            (a_overlay.x - u_overlayBoundsRel.x) / spanLon,
            (u_overlayBoundsRel.w - a_overlay.y) / spanLat
        );
    } else {
        v_uv = vec2(-1.0, -1.0);
    }
    v_isRoof = a_overlay.z;
}
`;

const FRAGMENT_SHADER_SRC = `
precision mediump float;

uniform float u_opacity;
uniform float u_overlayEnabled;
uniform float u_overlayOpacity;
uniform sampler2D u_overlayTex;

varying vec4 v_color;
varying vec2 v_uv;
varying float v_isRoof;

void main() {
    vec3 rgb = v_color.rgb;
    if (v_isRoof > 0.5 && u_overlayEnabled > 0.5 &&
        v_uv.x >= 0.0 && v_uv.x <= 1.0 &&
        v_uv.y >= 0.0 && v_uv.y <= 1.0) {
        vec4 ov = texture2D(u_overlayTex, v_uv);
        float ovA = clamp(ov.a * u_overlayOpacity, 0.0, 1.0);
        rgb = mix(rgb, ov.rgb, ovA);
    }
    gl_FragColor = vec4(rgb, v_color.a * u_opacity);
}
`;

export class Building3DLayer {
  constructor(options = {}) {
    this.id = options.id || 'building-3d-layer';
    this.type = 'custom';
    this.renderingMode = '3d';
    this.visible = options.visible !== undefined ? options.visible : true;
    this._rtcMatrix64 = new Float64Array(16);
    this._rtcMatrix32 = new Float32Array(16);

    this.map = null;
    this.gl = null;
    this.program = null;
    this.aPosLocation = null;
    this.aColorLocation = null;
    this.aOverlayLocation = null;
    this.uMatrixLocation = null;
    this.uOpacityLocation = null;
    this.uOverlayBoundsRelLocation = null;
    this.uOverlayEnabledLocation = null;
    this.uOverlayOpacityLocation = null;
    this.uOverlayTexLocation = null;
    this.opacity = 1.0;

    this.faceBuffer = null;
    this.lineBuffer = null;
    this.faceVertexCount = 0;
    this.lineVertexCount = 0;

    this.anchorMerc = { x: 0, y: 0, z: 0 };
    this.anchorLonLat = [0, 0];
    this.buildings = [];
    this.previewBuilding = null;
    this.hiddenBuildingIds = new Set();
    this.highlightedRoofFace = null;

    this._overlayCanvas = null;
    this._overlayBounds = null; // [minLon, minLat, maxLon, maxLat]
    this._overlayVisible = true;
    this._overlayOpacity = 1.0;
    this._overlayTexture = null;
    this._overlayDirty = false;
  }

  _initGLResources(gl) {
    const vs = gl.createShader(gl.VERTEX_SHADER);
    gl.shaderSource(vs, VERTEX_SHADER_SRC);
    gl.compileShader(vs);
    if (typeof gl.getShaderParameter === 'function' && !gl.getShaderParameter(vs, gl.COMPILE_STATUS)) {
      console.error('Building3DLayer vertex shader compile error:', gl.getShaderInfoLog?.(vs));
      gl.deleteShader(vs);
      this.program = null;
      return;
    }

    const fs = gl.createShader(gl.FRAGMENT_SHADER);
    gl.shaderSource(fs, FRAGMENT_SHADER_SRC);
    gl.compileShader(fs);
    if (typeof gl.getShaderParameter === 'function' && !gl.getShaderParameter(fs, gl.COMPILE_STATUS)) {
      console.error('Building3DLayer fragment shader compile error:', gl.getShaderInfoLog?.(fs));
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      this.program = null;
      return;
    }

    const program = gl.createProgram();
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);

    gl.deleteShader(vs);
    gl.deleteShader(fs);

    if (typeof gl.getProgramParameter === 'function' && !gl.getProgramParameter(program, gl.LINK_STATUS)) {
      console.error('Building3DLayer program link error:', gl.getProgramInfoLog?.(program));
      gl.deleteProgram(program);
      this.program = null;
      return;
    }

    this.program = program;
    this.aPosLocation = gl.getAttribLocation(this.program, 'a_pos');
    this.aColorLocation = gl.getAttribLocation(this.program, 'a_color');
    this.aOverlayLocation = gl.getAttribLocation(this.program, 'a_overlay');
    this.uMatrixLocation = gl.getUniformLocation(this.program, 'u_matrix');
    this.uOpacityLocation = gl.getUniformLocation(this.program, 'u_opacity');
    this.uOverlayBoundsRelLocation = gl.getUniformLocation(this.program, 'u_overlayBoundsRel');
    this.uOverlayEnabledLocation = gl.getUniformLocation(this.program, 'u_overlayEnabled');
    this.uOverlayOpacityLocation = gl.getUniformLocation(this.program, 'u_overlayOpacity');
    this.uOverlayTexLocation = gl.getUniformLocation(this.program, 'u_overlayTex');

    this.faceBuffer = gl.createBuffer();
    this.lineBuffer = gl.createBuffer();
    if (typeof gl.createTexture === 'function') {
      this._overlayTexture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, this._overlayTexture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.bindTexture(gl.TEXTURE_2D, null);
      if (this._overlayCanvas) {
        this._overlayDirty = true;
      }
    }
    this._rebuildGeometry();
  }

  onAdd(map, gl) {
    this.map = map;
    this.gl = gl;
    this._initGLResources(gl);

    const canvas = typeof map?.getCanvas === 'function' ? map.getCanvas() : null;
    if (canvas && typeof canvas.addEventListener === 'function') {
      this._onContextLost = () => {
        this.program = null;
        this.faceBuffer = null;
        this.lineBuffer = null;
        this._overlayTexture = null;
      };
      this._onContextRestored = () => {
        if (this.gl) {
          this._initGLResources(this.gl);
          this.map?.triggerRepaint?.();
        }
      };
      canvas.addEventListener('webglcontextlost', this._onContextLost);
      canvas.addEventListener('webglcontextrestored', this._onContextRestored);
    }
  }

  onRemove(map, gl) {
    const canvas = typeof map?.getCanvas === 'function' ? map.getCanvas() : null;
    if (canvas && typeof canvas.removeEventListener === 'function') {
      if (this._onContextLost) canvas.removeEventListener('webglcontextlost', this._onContextLost);
      if (this._onContextRestored) canvas.removeEventListener('webglcontextrestored', this._onContextRestored);
    }
    this._onContextLost = null;
    this._onContextRestored = null;
    if (this.faceBuffer) gl.deleteBuffer(this.faceBuffer);
    if (this.lineBuffer) gl.deleteBuffer(this.lineBuffer);
    if (this._overlayTexture && typeof gl.deleteTexture === 'function') {
      gl.deleteTexture(this._overlayTexture);
    }
    if (this.program) gl.deleteProgram(this.program);
    this.faceBuffer = null;
    this.lineBuffer = null;
    this._overlayTexture = null;
    this.program = null;
    this.gl = null;
    this.map = null;
  }

  setBuildingsFromOverrides(overrides) {
    this.buildings = (Array.isArray(overrides) ? overrides : []).filter(
      (ov) =>
        ov &&
        ov.type === 'building' &&
        Array.isArray(ov.polygon) &&
        ov.polygon.length >= 3 &&
        ov.building &&
        (ov.building.mode === 'simulated' || ov.building.mode === 'custom_mesh')
    );
    this._rebuildGeometry();
  }

  setPreviewBuilding(preview) {
    this.previewBuilding =
      preview && Array.isArray(preview.polygon) && preview.polygon.length >= 3 && preview.building
        ? preview
        : null;
    this._rebuildGeometry();
  }

  setHiddenBuildingIds(ids) {
    this.hiddenBuildingIds = new Set(ids ? Array.from(ids) : []);
    this._rebuildGeometry();
  }

  /**
   * Highlights a selected/hovered 3D roof face directly at its actual 3D roof elevation.
   */
  setHighlightedRoofFace(face) {
    const next = face && face.kind === '3d_roof_face' && Array.isArray(face.tris3D) ? face : null;
    if (next === this.highlightedRoofFace) return;
    this.highlightedRoofFace = next;
    this._rebuildGeometry();
  }

  setVisible(visible) {
    this.visible = Boolean(visible);
    if (this.map) this.map.triggerRepaint();
  }

  setOpacity(opacity) {
    const num = Number(opacity);
    const next = Number.isFinite(num) ? Math.max(0.05, Math.min(1.0, num)) : 1.0;
    if (Math.abs(next - this.opacity) < 1e-4) return;
    this.opacity = next;
    if (this.map) this.map.triggerRepaint();
  }

  /**
   * Connects the live 2D ShadowCanvasLayer / Solar Potential offscreen canvas
   * so upward-facing roof faces (nz > 0) drape real-time shadows and solar potential.
   */
  setOverlaySource({ canvas = null, bounds = null, visible = true, opacity = 1.0 } = {}) {
    this._overlayCanvas = canvas || null;
    this._overlayBounds = Array.isArray(bounds) && bounds.length === 4 ? bounds.slice() : null;
    this._overlayVisible = Boolean(visible);
    const op = Number(opacity);
    this._overlayOpacity = Number.isFinite(op) ? Math.max(0.0, Math.min(1.0, op)) : 1.0;
    this._overlayDirty = true;
    if (this.map) this.map.triggerRepaint();
  }

  _rebuildGeometry() {
    const items = [];
    const excludeId = this.previewBuilding?.id || null;
    for (const b of this.buildings) {
      if (excludeId && b.id === excludeId) continue;
      if (this.hiddenBuildingIds && this.hiddenBuildingIds.has(b.id)) continue;
      items.push({ polygon: b.polygon, spec: b.building, isPreview: false });
    }
    if (this.previewBuilding) {
      items.push({
        polygon: this.previewBuilding.polygon,
        spec: this.previewBuilding.building,
        isPreview: true
      });
    }

    if (items.length === 0 || !MercatorCoordinate) {
      this.faceVertexCount = 0;
      this.lineVertexCount = 0;
      if (this.map) this.map.triggerRepaint();
      return;
    }

    const meshes = items
      .map((it) => ({
        mesh: buildBuilding3DMesh(it.polygon, it.spec, { isPreview: it.isPreview }),
        isPreview: it.isPreview
      }))
      .filter((m) => m.mesh && m.mesh.triangles.length > 0);

    if (meshes.length === 0) {
      this.faceVertexCount = 0;
      this.lineVertexCount = 0;
      if (this.map) this.map.triggerRepaint();
      return;
    }

    // Anchor at first building centroid for RTC precision
    const anchorCenter = meshes[0].mesh.center;
    const anchor = MercatorCoordinate.fromLngLat(anchorCenter, 0);
    this.anchorMerc = { x: anchor.x, y: anchor.y, z: anchor.z || 0 };
    this.anchorLonLat = [anchorCenter[0], anchorCenter[1]];

    const faceArr = [];
    const lineArr = [];

    const pushVert = (arr, merc, color, dLon, dLat, isRoofFlag) => {
      arr.push(
        merc.x - this.anchorMerc.x,
        merc.y - this.anchorMerc.y,
        (merc.z || 0) - this.anchorMerc.z,
        color[0],
        color[1],
        color[2],
        color[3],
        dLon,
        dLat,
        isRoofFlag
      );
    };

    for (const { mesh, isPreview } of meshes) {
      const [cLon, cLat] = mesh.center;
      const mPerLon = mesh.mPerLon;
      const toWorld = (pt) => {
        const lon = cLon + pt[0] / mPerLon;
        const lat = cLat + pt[1] / METERS_PER_DEG_LAT;
        return {
          merc: MercatorCoordinate.fromLngLat([lon, lat], pt[2]),
          dLon: lon - this.anchorLonLat[0],
          dLat: lat - this.anchorLonLat[1]
        };
      };

      for (const tri of mesh.triangles) {
        const w0 = toWorld(tri.p0);
        const w1 = toWorld(tri.p1);
        const w2 = toWorld(tri.p2);
        const roofFlag = (!isPreview && tri.isRoof) ? 1.0 : 0.0;
        pushVert(faceArr, w0.merc, tri.color, w0.dLon, w0.dLat, roofFlag);
        pushVert(faceArr, w1.merc, tri.color, w1.dLon, w1.dLat, roofFlag);
        pushVert(faceArr, w2.merc, tri.color, w2.dLon, w2.dLat, roofFlag);
      }
      for (const edge of mesh.edges) {
        const w0 = toWorld(edge.p0);
        const w1 = toWorld(edge.p1);
        pushVert(lineArr, w0.merc, edge.color, w0.dLon, w0.dLat, 0.0);
        pushVert(lineArr, w1.merc, edge.color, w1.dLon, w1.dLat, 0.0);
      }
    }

    // Emit 3D roof face highlight directly onto the roof plane (elevated +0.05m / +0.08m)
    if (this.highlightedRoofFace && Array.isArray(this.highlightedRoofFace.center)) {
      const [hLon, hLat] = this.highlightedRoofFace.center;
      const hMPerLon = this.highlightedRoofFace.mPerLon || 1;
      const toHighlightWorld = (pt, zLift) => {
        const lon = hLon + pt[0] / hMPerLon;
        const lat = hLat + pt[1] / METERS_PER_DEG_LAT;
        return {
          merc: MercatorCoordinate.fromLngLat([lon, lat], (pt[2] || 0) + zLift),
          dLon: lon - this.anchorLonLat[0],
          dLat: lat - this.anchorLonLat[1]
        };
      };
      const fillCol = [0.98, 0.76, 0.16, 0.34];
      const strokeCol = [1.0, 0.94, 0.48, 0.98];
      for (const tri of this.highlightedRoofFace.tris3D || []) {
        const w0 = toHighlightWorld(tri.p0, 0.05);
        const w1 = toHighlightWorld(tri.p1, 0.05);
        const w2 = toHighlightWorld(tri.p2, 0.05);
        pushVert(faceArr, w0.merc, fillCol, w0.dLon, w0.dLat, 0.0);
        pushVert(faceArr, w1.merc, fillCol, w1.dLon, w1.dLat, 0.0);
        pushVert(faceArr, w2.merc, fillCol, w2.dLon, w2.dLat, 0.0);
      }
      for (const edge of this.highlightedRoofFace.perimeterEdges3D || []) {
        const w0 = toHighlightWorld(edge.p0, 0.08);
        const w1 = toHighlightWorld(edge.p1, 0.08);
        pushVert(lineArr, w0.merc, strokeCol, w0.dLon, w0.dLat, 0.0);
        pushVert(lineArr, w1.merc, strokeCol, w1.dLon, w1.dLat, 0.0);
      }
    }

    const faceData = new Float32Array(faceArr);
    const lineData = new Float32Array(lineArr);
    this.faceVertexCount = faceData.length / 10;
    this.lineVertexCount = lineData.length / 10;

    if (this.gl && this.faceBuffer && this.lineBuffer) {
      const gl = this.gl;
      gl.bindBuffer(gl.ARRAY_BUFFER, this.faceBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, faceData, gl.STATIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.lineBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, lineData, gl.STATIC_DRAW);
    }

    if (this.map) this.map.triggerRepaint();
  }

  render(gl, args) {
    if (!this.visible || !this.program || (this.faceVertexCount === 0 && this.lineVertexCount === 0)) {
      return;
    }

    // MapLibre GL JS v5 passes CustomRenderMethodInput ({ defaultProjectionData: { mainMatrix }, ... })
    // whereas v4 / tests pass a 16-element matrix directly.
    const matrix = args?.defaultProjectionData?.mainMatrix || args?.modelViewProjectionMatrix || args;
    if (!matrix || matrix.length < 16) {
      return;
    }

    // Apply RTC translation to projection matrix using pre-allocated scratch buffers
    const rtcMatrix = this._rtcMatrix64;
    rtcMatrix.set(matrix);
    const ax = this.anchorMerc.x;
    const ay = this.anchorMerc.y;
    const az = this.anchorMerc.z;
    rtcMatrix[12] = matrix[0] * ax + matrix[4] * ay + matrix[8] * az + matrix[12];
    rtcMatrix[13] = matrix[1] * ax + matrix[5] * ay + matrix[9] * az + matrix[13];
    rtcMatrix[14] = matrix[2] * ax + matrix[6] * ay + matrix[10] * az + matrix[14];
    rtcMatrix[15] = matrix[3] * ax + matrix[7] * ay + matrix[11] * az + matrix[15];

    const rtcMatrix32 = this._rtcMatrix32;
    for (let i = 0; i < 16; i++) rtcMatrix32[i] = rtcMatrix[i];

    gl.useProgram(this.program);
    gl.uniformMatrix4fv(this.uMatrixLocation, false, rtcMatrix32);
    if (this.uOpacityLocation) {
      gl.uniform1f(this.uOpacityLocation, this.opacity);
    }

    const hasOverlay = Boolean(
      this._overlayVisible &&
      this._overlayCanvas &&
      this._overlayCanvas.width > 0 &&
      this._overlayCanvas.height > 0 &&
      this._overlayBounds &&
      this._overlayTexture &&
      typeof gl.activeTexture === 'function'
    );
    if (hasOverlay) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this._overlayTexture);
      if (this._overlayDirty && typeof gl.texImage2D === 'function') {
        try {
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this._overlayCanvas);
          this._overlayDirty = false;
        } catch (_) {
          // Ignore transient canvas upload errors
        }
      }
      if (this.uOverlayTexLocation) gl.uniform1i(this.uOverlayTexLocation, 0);
      if (this.uOverlayBoundsRelLocation) {
        const [minLon, minLat, maxLon, maxLat] = this._overlayBounds;
        gl.uniform4f(
          this.uOverlayBoundsRelLocation,
          minLon - this.anchorLonLat[0],
          minLat - this.anchorLonLat[1],
          maxLon - this.anchorLonLat[0],
          maxLat - this.anchorLonLat[1]
        );
      }
      if (this.uOverlayEnabledLocation) gl.uniform1f(this.uOverlayEnabledLocation, 1.0);
      if (this.uOverlayOpacityLocation) gl.uniform1f(this.uOverlayOpacityLocation, this._overlayOpacity);
    } else {
      if (this.uOverlayBoundsRelLocation) gl.uniform4f(this.uOverlayBoundsRelLocation, 0, 0, 0, 0);
      if (this.uOverlayEnabledLocation) gl.uniform1f(this.uOverlayEnabledLocation, 0.0);
      if (this.uOverlayOpacityLocation) gl.uniform1f(this.uOverlayOpacityLocation, 0.0);
    }

    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    if (typeof gl.depthMask === 'function') gl.depthMask(true);
    gl.enable(gl.BLEND);
    if (typeof gl.blendFuncSeparate === 'function') {
      gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    } else {
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    }
    gl.disable(gl.CULL_FACE);

    const stride = 10 * 4;
    if (this.faceVertexCount > 0) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.faceBuffer);
      gl.enableVertexAttribArray(this.aPosLocation);
      gl.vertexAttribPointer(this.aPosLocation, 3, gl.FLOAT, false, stride, 0);
      gl.enableVertexAttribArray(this.aColorLocation);
      gl.vertexAttribPointer(this.aColorLocation, 4, gl.FLOAT, false, stride, 3 * 4);
      if (this.aOverlayLocation !== null && this.aOverlayLocation >= 0) {
        gl.enableVertexAttribArray(this.aOverlayLocation);
        gl.vertexAttribPointer(this.aOverlayLocation, 3, gl.FLOAT, false, stride, 7 * 4);
      }
      gl.drawArrays(gl.TRIANGLES, 0, this.faceVertexCount);
    }

    if (this.lineVertexCount > 0) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.lineBuffer);
      gl.enableVertexAttribArray(this.aPosLocation);
      gl.vertexAttribPointer(this.aPosLocation, 3, gl.FLOAT, false, stride, 0);
      gl.enableVertexAttribArray(this.aColorLocation);
      gl.vertexAttribPointer(this.aColorLocation, 4, gl.FLOAT, false, stride, 3 * 4);
      if (this.aOverlayLocation !== null && this.aOverlayLocation >= 0) {
        gl.enableVertexAttribArray(this.aOverlayLocation);
        gl.vertexAttribPointer(this.aOverlayLocation, 3, gl.FLOAT, false, stride, 7 * 4);
      }
      gl.drawArrays(gl.LINES, 0, this.lineVertexCount);
    }
    if (hasOverlay) {
      gl.bindTexture(gl.TEXTURE_2D, null);
    }
  }
}
