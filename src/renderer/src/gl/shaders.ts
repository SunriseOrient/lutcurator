export const VERT_SRC = /* glsl */ `#version 300 es
in vec2 aPos;
uniform vec2 uScale;   // 保持宽高比：照片比画布更宽时压缩 y，更高时压缩 x
out vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos * uScale, 0.0, 1.0);
}
`

/**
 * 四面体插值必须与 src/main/services/lutApply.ts 的 tetra() 逐步等价。
 * uSplit >= 0 时，左侧（x < uSplit）显示原图，右侧显示 LUT 效果。
 */
export const FRAG_SRC = /* glsl */ `#version 300 es
precision highp float;
precision highp sampler2D;
precision highp sampler3D;

in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uPhoto;
uniform sampler3D uLut;
uniform float uIntensity;
uniform float uSplit;
uniform vec3 uDMin;
uniform vec3 uDMax;
uniform bool uHasLut;

vec3 tetrahedral(vec3 rgb) {
  ivec3 N = textureSize(uLut, 0);
  ivec3 hi = N - ivec3(1);

  vec3 t = clamp((rgb - uDMin) / max(uDMax - uDMin, vec3(1e-6)), 0.0, 1.0);
  vec3 p = t * vec3(hi);

  ivec3 i0 = clamp(ivec3(floor(p)), ivec3(0), hi);
  ivec3 i1 = min(i0 + ivec3(1), hi);
  vec3 f = p - vec3(i0);

  vec3 c000 = texelFetch(uLut, ivec3(i0.x, i0.y, i0.z), 0).rgb;
  vec3 c100 = texelFetch(uLut, ivec3(i1.x, i0.y, i0.z), 0).rgb;
  vec3 c010 = texelFetch(uLut, ivec3(i0.x, i1.y, i0.z), 0).rgb;
  vec3 c001 = texelFetch(uLut, ivec3(i0.x, i0.y, i1.z), 0).rgb;
  vec3 c110 = texelFetch(uLut, ivec3(i1.x, i1.y, i0.z), 0).rgb;
  vec3 c101 = texelFetch(uLut, ivec3(i1.x, i0.y, i1.z), 0).rgb;
  vec3 c011 = texelFetch(uLut, ivec3(i0.x, i1.y, i1.z), 0).rgb;
  vec3 c111 = texelFetch(uLut, ivec3(i1.x, i1.y, i1.z), 0).rgb;

  float fx = f.x, fy = f.y, fz = f.z;

  if (fx >= fy) {
    if (fy >= fz) {
      return c000 * (1.0 - fx) + c100 * (fx - fy) + c110 * (fy - fz) + c111 * fz;
    } else if (fx >= fz) {
      return c000 * (1.0 - fx) + c100 * (fx - fz) + c101 * (fz - fy) + c111 * fy;
    }
    return c000 * (1.0 - fz) + c001 * (fz - fx) + c101 * (fx - fy) + c111 * fy;
  } else {
    if (fz >= fy) {
      return c000 * (1.0 - fz) + c001 * (fz - fy) + c011 * (fy - fx) + c111 * fx;
    } else if (fz >= fx) {
      return c000 * (1.0 - fy) + c010 * (fy - fz) + c011 * (fz - fx) + c111 * fx;
    }
    return c000 * (1.0 - fy) + c010 * (fy - fx) + c110 * (fx - fz) + c111 * fz;
  }
}

void main() {
  vec3 src = texture(uPhoto, vUv).rgb;
  vec3 outc = src;

  if (uHasLut) {
    vec3 graded = tetrahedral(src);
    outc = mix(src, graded, uIntensity);
  }

  if (uSplit >= 0.0 && vUv.x < uSplit) {
    outc = src;
  }

  fragColor = vec4(outc, 1.0);
}
`
