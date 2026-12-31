import fragment from './field.frag?raw'

// Characters are sorted by how much ink each one really has in the loaded font.
const CHARS = " .`',:;-~^!=+<*icvxrzsoeaunJCLY7T1523460SZXOUDGKHNRQB8&%#$@MW"
const LINES = '|/\\-'
const token = (name) =>
  getComputedStyle(document.documentElement)
    .getPropertyValue(name)
    .match(/[\d.]+/g)
    .map(Number)

const hash = (x, y) => {
  const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453
  return s - Math.floor(s)
}
const LATTICE = Float32Array.from({ length: 65536 }, (_, i) => hash(i & 255, i >> 8))
function noise(x, y) {
  const xi = Math.floor(x),
    yi = Math.floor(y)
  let u = x - xi,
    v = y - yi
  u *= u * (3 - 2 * u)
  v *= v * (3 - 2 * v)
  const at = (a, b) => LATTICE[(((yi + b) & 255) << 8) | ((xi + a) & 255)]
  const top = at(0, 0) + (at(1, 0) - at(0, 0)) * u,
    low = at(0, 1) + (at(1, 1) - at(0, 1)) * u
  return top + (low - top) * v
}
const clamp = (v, a, b) => Math.min(b, Math.max(a, v))

// Draws every character in every color once, so a frame only copies. Each color is a row.
function makeAtlas(dw, dh, colors) {
  const all = CHARS + LINES
  const atlas = Object.assign(document.createElement('canvas'), {
    width: all.length * dw,
    height: colors.length * dh,
  })
  const a = atlas.getContext('2d', { willReadFrequently: true })
  a.font = `800 ${dh * 0.98}px "JetBrains Mono"`
  a.textAlign = 'center'
  a.textBaseline = 'alphabetic'
  for (let ink = 0; ink < colors.length; ink++) {
    a.fillStyle = colors[ink]
    ;[...all].forEach((char, i) => {
      a.save()
      a.beginPath()
      a.rect(i * dw, ink * dh, dw, dh)
      a.clip()
      a.fillText(char, (i + 0.5) * dw, (ink + 0.8) * dh)
      a.restore()
    })
  }
  const weigh = (i) => {
    const { data } = a.getImageData(i * dw, 0, dw, dh)
    let sum = 0
    for (let p = 3; p < data.length; p += 4) sum += data[p]
    return sum
  }
  const weights = [...CHARS].map((_, i) => ({ i, w: weigh(i) })).sort((p, q) => p.w - q.w)
  const max = weights.at(-1).w
  const ramp = Array.from(
    { length: 64 },
    (_, n) =>
      weights.reduce((best, c) =>
        Math.abs(c.w / max - n / 63) < Math.abs(best.w / max - n / 63) ? c : best,
      ).i,
  )
  return { atlas, ramp }
}

// The field: the stone's marble carried faintly across the background. The pointer lights it up
// nearby and leaves a short wake. It keeps clear of the stones and goes quiet behind the copy.
const FIELD_CELL = { w: 6, h: 10 } // CSS pixels per character
const GLOW = 190 // radius of the pointer's light, in CSS pixels
const WAKE = 0.7 // seconds for the light to fade to about a third
const REST = 0.26 // strength of the veins away from the pointer
const LIT = 0.5 // strength the pointer adds
const LEVELS = 16 // steps of opacity in the field's atlas, strongest first
const QUIET = 48 // CSS pixels for the field to come back to full strength beside text

function createGrid(width, height, dpr) {
  const fw = Math.round(FIELD_CELL.w * dpr)
  const fh = Math.round(FIELD_CELL.h * dpr)
  const cols = Math.ceil(width / fw)
  const rows = Math.ceil(height / fh)
  const marks = new Float32Array(cols * rows * 2) // calm and grain for each cell
  for (let i = 0; i < cols * rows; i++) marks[i * 2 + 1] = hash((i % cols) * fw, Math.floor(i / cols) * fh)
  const colors = ['--emerald', '--paper'].flatMap((name) =>
    Array.from({ length: LEVELS }, (_, i) => `rgba(${token(name)}, ${1 - i / LEVELS})`),
  )
  const heat = new Float32Array(cols * rows)
  return { width, height, dpr, fw, fh, cols, rows, marks, heat, warm: false, ...makeAtlas(fw, fh, colors) }
}

// Visits the cells whose centers are within reach of a box, in CSS pixels.
function nearby({ cols, rows, fw, fh, dpr }, [l, t, r, b], reach, visit) {
  const w = fw / dpr,
    h = fh / dpr
  const right = Math.min(cols - 1, Math.floor((r + reach) / w))
  const bottom = Math.min(rows - 1, Math.floor((b + reach) / h))
  for (let row = Math.max(0, Math.floor((t - reach) / h)); row <= bottom; row++)
    for (let col = Math.max(0, Math.floor((l - reach) / w)); col <= right; col++) {
      const dx = Math.max(l - (col + 0.5) * w, 0, (col + 0.5) * w - r)
      const dy = Math.max(t - (row + 0.5) * h, 0, (row + 0.5) * h - b)
      const gap = Math.sqrt(dx * dx + dy * dy)
      if (gap < reach) visit(row * cols + col, gap)
    }
}

// One box per line of text, so the space beside a short line stays lit.
function textBoxes(canvas) {
  const box = canvas.getBoundingClientRect()
  const parts = 'nav > *, .copy > :not(.slot), .terminal, .start > *, figcaption > *, .actions > *'
  return [...document.querySelectorAll(parts)].flatMap((el) => {
    if (el.inert || getComputedStyle(el).visibility === 'hidden') return []
    const range = document.createRange()
    range.selectNode(el)
    return [...range.getClientRects()].map((r) => [
      r.left - box.left,
      r.top - box.top,
      r.right - box.left,
      r.bottom - box.top,
    ])
  })
}

function hush(grid, boxes) {
  const { marks } = grid
  for (let i = 0; i < marks.length; i += 2) marks[i] = 1
  for (const box of boxes)
    nearby(grid, box, QUIET, (i, gap) => {
      marks[i * 2] = Math.min(marks[i * 2], 0.15 + (0.85 * gap) / QUIET)
    })
}

function warm(grid, dt, pointer, still) {
  const { heat } = grid
  const lit = !still && pointer.power > 0.002
  if (!lit && !grid.warm) return
  const fade = still ? 0 : Math.exp(-dt / WAKE)
  grid.warm = lit
  for (let i = 0; i < heat.length; i++) {
    if (!heat[i]) continue
    heat[i] = heat[i] * fade < 0.002 ? 0 : heat[i] * fade
    if (heat[i]) grid.warm = true
  }
  if (!lit) return
  nearby(grid, [pointer.x, pointer.y, pointer.x, pointer.y], GLOW, (i, gap) => {
    const near = 1 - gap / GLOW
    heat[i] = Math.max(heat[i], near * near * (3 - 2 * near) * pointer.power)
  })
}

const vertex = `#version 300 es
void main() {
  gl_Position = vec4(gl_VertexID == 1 ? 3 : -1, gl_VertexID == 2 ? 3 : -1, 0, 1);
}`

function gpu(gl) {
  const program = gl.createProgram()
  for (const [type, source] of [
    [gl.VERTEX_SHADER, vertex],
    [gl.FRAGMENT_SHADER, fragment],
  ]) {
    const shader = gl.createShader(type)
    gl.shaderSource(shader, source)
    gl.compileShader(shader)
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(shader))
    gl.attachShader(program, shader)
    gl.deleteShader(shader)
  }
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program))
  gl.useProgram(program)
  const uniform = (name) => gl.getUniformLocation(program, name)
  ;['lattice', 'marks', 'heat', 'letters'].forEach((name, unit) => {
    gl.uniform1i(uniform(name), unit)
    gl.activeTexture(gl.TEXTURE0 + unit)
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture())
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
  })
  const upload = (unit, inside, format, cols, rows, data) => {
    gl.activeTexture(gl.TEXTURE0 + unit)
    gl.texImage2D(gl.TEXTURE_2D, 0, inside, cols, rows, 0, format, gl.FLOAT, data)
  }
  upload(0, gl.R32F, gl.RED, 256, 256, LATTICE)
  const time = uniform('time'),
    arrival = uniform('arrive')
  let grid, warmed
  return {
    load(next) {
      grid = next
      warmed = true
      upload(1, gl.RG32F, gl.RG, grid.cols, grid.rows, grid.marks)
      gl.activeTexture(gl.TEXTURE3)
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, grid.atlas)
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
      gl.uniform1iv(uniform('ramp'), grid.ramp)
      gl.uniform2i(uniform('cell'), grid.fw, grid.fh)
      gl.uniform1i(uniform('height'), grid.height)
      gl.uniform1f(uniform('dpr'), grid.dpr)
      gl.viewport(0, 0, grid.width, grid.height)
    },
    hush() {
      upload(1, gl.RG32F, gl.RG, grid.cols, grid.rows, grid.marks)
    },
    draw(t, arrive) {
      // One more upload after the wake dies out clears the last of it.
      if (grid.warm || warmed) upload(2, gl.R32F, gl.RED, grid.cols, grid.rows, grid.heat)
      warmed = grid.warm
      gl.uniform1f(time, t)
      gl.uniform1f(arrival, arrive)
      gl.drawArrays(gl.TRIANGLES, 0, 3)
    },
  }
}

// Canvas fallback for browsers without WebGL. It copies every glyph on the CPU, so main.js
// holds it to about 30 frames a second.
function software(canvas) {
  const ctx = canvas.getContext('2d')
  let grid
  return {
    capped: true,
    load(next) {
      grid = next
    },
    hush() {},
    draw(t, arrive) {
      const { width, height, dpr, fw, fh, cols, marks, heat, atlas, ramp } = grid
      ctx.clearRect(0, 0, width, height)
      for (let i = 0; i < heat.length; i++) {
        const px = (i % cols) * fw,
          py = Math.floor(i / cols) * fh
        const x = ((px + fw / 2) / dpr) * 0.0075,
          y = ((py + fh / 2) / dpr) * 0.0075
        const warp = noise(x + t * 0.03, y - t * 0.02) * 4
        const ridge = 1 - Math.abs(noise(x * 1.1 + warp, y * 0.8 + warp * 0.7 + 9) - 0.5) * 2
        const vein = clamp((ridge - 0.8) / 0.2, 0, 1)
        if (!vein && heat[i] < 0.02) continue
        const cloud = noise(x * 2 + warp * 0.5 + 40, y * 1.6 + warp * 0.3)
        const strength = (vein * REST + heat[i] * LIT * (0.35 + cloud * 0.65)) * marks[i * 2] * arrive
        const level = Math.round(strength * LEVELS)
        if (level < 1) continue
        const cover = 0.12 + vein * 0.3 + heat[i] * cloud * 0.4 + (marks[i * 2 + 1] - 0.5) * 0.12
        const paper = vein * heat[i] > 0.25
        const row = (paper ? LEVELS : 0) + LEVELS - Math.min(LEVELS, paper ? Math.round(level * 1.4) : level)
        const char = ramp[Math.round(clamp(cover, 0, 1) * 63)]
        ctx.drawImage(atlas, char * fw, row * fh, fw, fh, px, py, fw, fh)
      }
    },
  }
}

export function createField(canvas) {
  let grid, quiet, easing
  // Software rendering of the shader is no faster than the fallback, so leave that to it.
  const gl = canvas.getContext('webgl2', { antialias: false, depth: false, failIfMajorPerformanceCaveat: true })
  const start = () => {
    try {
      return gpu(gl)
    } catch (error) {
      console.warn('The background is using its canvas fallback.', error)
      // A canvas keeps its first kind of context, so 2D needs a new one.
      const fresh = canvas.cloneNode()
      canvas.replaceWith(fresh)
      canvas = fresh
      return software(canvas)
    }
  }
  let paint = gl ? start() : software(canvas)
  canvas.addEventListener('webglcontextlost', (event) => event.preventDefault())
  canvas.addEventListener('webglcontextrestored', () => {
    paint = start()
    if (grid) paint.load(grid)
  })
  return {
    get capped() {
      return Boolean(paint.capped)
    },
    // Safe to call often: it only redoes what a new size or moved text makes stale.
    fit(dpr, ease) {
      const width = Math.round(canvas.clientWidth * dpr)
      const height = Math.round(canvas.clientHeight * dpr)
      const resized = grid?.width !== width || grid.height !== height || grid.dpr !== dpr
      const boxes = textBoxes(canvas)
      if (!resized && String(boxes) === quiet) return
      if (resized) {
        canvas.width = width
        canvas.height = height
        grid = createGrid(width, height, dpr)
      }
      quiet = String(boxes)
      // Moved text eases its quiet zone over; a new size takes it at once.
      const from = !resized && ease && grid.marks.slice()
      hush(grid, boxes)
      easing = from && { from, to: grid.marks.slice(), done: 0 }
      if (easing) grid.marks.set(from)
      paint.load(grid)
    },
    draw(t, dt, pointer, still) {
      if (easing) {
        const { from, to } = easing
        const done = still ? 1 : Math.min(1, easing.done + dt / 0.3)
        for (let i = 0; i < from.length; i += 2) grid.marks[i] = from[i] + (to[i] - from[i]) * done
        paint.hush()
        easing.done = done
        if (done === 1) easing = null
      }
      warm(grid, dt, pointer, still)
      paint.draw(t, clamp(t / 2, 0, 1))
    },
  }
}
