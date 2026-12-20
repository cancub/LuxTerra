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

uniform mat4 u_matrix;

varying vec4 v_color;

void main() {
    gl_Position = u_matrix * vec4(a_pos, 1.0);
    v_color = a_color;
}
`;

const FRAGMENT_SHADER_SRC = `
precision mediump float;

uniform float u_opacity;
varying vec4 v_color;

void main() {
    gl_FragColor = vec4(v_color.rgb, v_color.a * u_opacity);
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
    this.uMatrixLocation = null;
    this.uOpacityLocation = null;
    this.opacity = 1.0;

    this.faceBuffer = null;
    this.lineBuffer = null;
    this.faceVertexCount = 0;
    this.lineVertexCount = 0;

    this.anchorMerc = { x: 0, y: 0, z: 0 };
    this.buildings = [];
    this.previewBuilding = null;
    this.hiddenBuildingIds = new Set();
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
    this.uMatrixLocation = gl.getUniformLocation(this.program, 'u_matrix');
    this.uOpacityLocation = gl.getUniformLocation(this.program, 'u_opacity');

    this.faceBuffer = gl.createBuffer();
    this.lineBuffer = gl.createBuffer();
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
    if (this.program) gl.deleteProgram(this.program);
    this.faceBuffer = null;
    this.lineBuffer = null;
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
        mesh: buildBuilding3DMesh(it.polygon, it.spec, { isPreview: it.isPreview })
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

    const faceArr = [];
    const lineArr = [];

    const pushVert = (arr, merc, color) => {
      arr.push(
        merc.x - this.anchorMerc.x,
        merc.y - this.anchorMerc.y,
        (merc.z || 0) - this.anchorMerc.z,
        color[0],
        color[1],
        color[2],
        color[3]
      );
    };

    for (const { mesh } of meshes) {
      const [cLon, cLat] = mesh.center;
      const mPerLon = mesh.mPerLon;
      const toMerc = (pt) => {
        const lon = cLon + pt[0] / mPerLon;
        const lat = cLat + pt[1] / METERS_PER_DEG_LAT;
        return MercatorCoordinate.fromLngLat([lon, lat], pt[2]);
      };

      for (const tri of mesh.triangles) {
        pushVert(faceArr, toMerc(tri.p0), tri.color);
        pushVert(faceArr, toMerc(tri.p1), tri.color);
        pushVert(faceArr, toMerc(tri.p2), tri.color);
      }
      for (const edge of mesh.edges) {
        pushVert(lineArr, toMerc(edge.p0), edge.color);
        pushVert(lineArr, toMerc(edge.p1), edge.color);
      }
    }

    const faceData = new Float32Array(faceArr);
    const lineData = new Float32Array(lineArr);
    this.faceVertexCount = faceData.length / 7;
    this.lineVertexCount = lineData.length / 7;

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

    const stride = 7 * 4;
    if (this.faceVertexCount > 0) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.faceBuffer);
      gl.enableVertexAttribArray(this.aPosLocation);
      gl.vertexAttribPointer(this.aPosLocation, 3, gl.FLOAT, false, stride, 0);
      gl.enableVertexAttribArray(this.aColorLocation);
      gl.vertexAttribPointer(this.aColorLocation, 4, gl.FLOAT, false, stride, 3 * 4);
      gl.drawArrays(gl.TRIANGLES, 0, this.faceVertexCount);
    }

    if (this.lineVertexCount > 0) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.lineBuffer);
      gl.enableVertexAttribArray(this.aPosLocation);
      gl.vertexAttribPointer(this.aPosLocation, 3, gl.FLOAT, false, stride, 0);
      gl.enableVertexAttribArray(this.aColorLocation);
      gl.vertexAttribPointer(this.aColorLocation, 4, gl.FLOAT, false, stride, 3 * 4);
      gl.drawArrays(gl.LINES, 0, this.lineVertexCount);
    }
  }
}
