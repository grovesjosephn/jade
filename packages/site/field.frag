#version 300 es
precision highp float;
precision highp int;
// The same marble as software() in field.js, one glyph per cell. Keep the two in step.
uniform sampler2D lattice;
uniform sampler2D marks;
uniform sampler2D heat;
uniform sampler2D letters;
uniform ivec2 cell;
uniform int height;
uniform int ramp[64];
uniform float dpr;
uniform float time;
uniform float arrive;
out vec4 pixel;

const float LEVELS = 16.0;

float corner(ivec2 p) {
  return texelFetch(lattice, p & 255, 0).r;
}

float noise(vec2 p) {
  vec2 base = floor(p), f = p - base;
  f = f*f*(3.0-2.0*f);
  ivec2 i = ivec2(base);
  return mix(mix(corner(i), corner(i+ivec2(1,0)), f.x),
             mix(corner(i+ivec2(0,1)), corner(i+1), f.x), f.y);
}

void main() {
  pixel = vec4(0);
  // Rows count down from the top, as they do in the grid.
  ivec2 at = ivec2(int(gl_FragCoord.x), height - 1 - int(gl_FragCoord.y));
  ivec2 id = at / cell;
  vec2 p = (vec2(id) + .5) * vec2(cell) / dpr * .0075;
  float glow = texelFetch(heat, id, 0).r;
  vec2 mark = texelFetch(marks, id, 0).rg;

  float warp = noise(p + vec2(.03,-.02) * time) * 4.0;
  float ridge = 1.0 - abs(noise(p * vec2(1.1,.8) + warp * vec2(1,.7) + vec2(0,9)) - .5) * 2.0;
  float vein = clamp((ridge - .8) / .2, 0.0, 1.0);
  if (vein == 0.0 && glow < .02) return;
  float cloud = noise(p * vec2(2,1.6) + warp * vec2(.5,.3) + vec2(40,0));
  float strength = (vein * .26 + glow * .5 * (.35 + cloud * .65)) * mark.x * arrive;
  float level = floor(strength * LEVELS + .5);
  if (level < 1.0) return;

  float cover = .12 + vein * .3 + glow * cloud * .4 + (mark.y - .5) * .12;
  bool paper = vein * glow > .25;
  if (paper) level = floor(level * 1.4 + .5);
  int row = int((paper ? LEVELS : 0.0) + LEVELS - min(LEVELS, level));
  int glyph = ramp[int(clamp(cover, 0.0, 1.0) * 63.0 + .5)];
  pixel = texelFetch(letters, at - id * cell + ivec2(glyph, row) * cell, 0);
}
