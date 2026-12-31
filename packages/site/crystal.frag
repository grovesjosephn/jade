#version 300 es
precision highp float;
in vec2 point;
in vec4 influx;
in vec3 pigment;
in float growth;
in float distanceFromRoot;
uniform sampler2D letters;
uniform vec2 cell;
uniform float time;
uniform float night;
uniform vec3 pointer;
out vec4 pixel;

float hash(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * vec3(.1031,.1030,.0973));
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}

float noise(vec2 p) {
  vec2 base = floor(p), f = fract(p);
  f = f*f*(3.0-2.0*f);
  return mix(mix(hash(base), hash(base+vec2(1,0)), f.x),
             mix(hash(base+vec2(0,1)), hash(base+1.0), f.x), f.y);
}

void main() {
  // Sample illumination at the character center. The glyph stays on the
  // terminal grid even while its stone changes width or angle.
  vec2 grid = (point + vec2(19,0)) / cell;
  vec2 id = floor(grid);
  vec2 p = (id + .5) * cell - vec2(19,0);
  float grain = hash(id);
  float wave = noise(p * .045 + vec2(.10,-.065) * time);
  float cloud = noise(p * .081 + wave * 2.4 + vec2(-.11,.13) * time);
  float vein = 1.0 - smoothstep(.0,.066,abs(cloud-.48));
  float band = p.x + .52*p.y + 3.0*wave - (mod(time,7.5)*37.0-38.0);
  float glint = exp(-band*band*.026) + .45*exp(-pow(abs(band-11.0),2.0)*.24);
  float hover = pointer.z * (1.0-smoothstep(0.0,29.0,distance(p,pointer.xy)));
  float arrival = growth*1.32 - distanceFromRoot + (grain-.5)*.13;

  // Only the center receives this wave. Start at the shared foot as
  // the outgoing glyphs reach it, then let the pigment diffuse upward.
  float path = smoothstep(.36,.98,influx.a);
  float head = mix(114.0,6.0,path);
  float offset = (p.y - head + 8.0*(cloud-.5)) / (13.0 + 14.0*path);
  float pulse = exp(-offset*offset) * smoothstep(.34,.56,influx.a)
              * (1.0-smoothstep(.60,.96,influx.a));

  float edge = 1.0-smoothstep(.0,.24,arrival);
  float shine = .2*pulse + .42*vein + .8*glint + .82*hover + .85*edge;
  float light = .48*wave + .52*cloud;
  float weight = clamp(.24 + .53*light + .32*grain + .34*shine,0.0,.999);
  float glyph = floor(weight*32.0);
  if (edge > .1) glyph = floor(32.0*hash(id+floor(time*14.0)));
  // Use the continuous grid for mip selection, not the discontinuous
  // glyph index. Otherwise adjacent letters bleed into each other.
  vec2 uv = vec2((glyph+fract(grid.x))/32.0,fract(grid.y));
  vec2 stride = vec2(1.0/32.0,1.0);
  float ink = textureGrad(letters, uv, dFdx(grid)*stride, dFdy(grid)*stride).a;

  if (arrival < 0.0) discard;
  vec3 color = mix(pigment, influx.rgb, .82*pulse) * (.66 + .55*light + .29*night);
  color = mix(color, vec3(1.0,.99,.91), min(.92,shine*(.64+.19*night)));
  float base = .12 + .15*light + .21*shine + .11*night;
  pixel = vec4(color, mix(base,1.0,ink)*smoothstep(.0,.07,arrival));
}
