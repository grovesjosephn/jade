import { jobs, story } from './story.js'
import fragment from './crystal.frag?raw'
import logo from '../../docs/brand/jade-icon-color.svg?raw'

// Only polygon coordinates and pigments come from the design. No artwork
// is swapped during a transition. Adjacent Arc poses share vertex order.
const frames = import.meta.glob('./design/assets/arc*.svg', {
  eager: true,
  query: '?raw',
  import: 'default',
})
// Every stone is four facets.
function stones(svg) {
  const doc = new DOMParser().parseFromString(svg, 'image/svg+xml')
  const facets = Array.from(doc.querySelectorAll('path'), (path) => ({
    fill: path
      .getAttribute('fill')
      .slice(1)
      .match(/../g)
      .map((hex) => parseInt(hex, 16) / 255),
    points: path
      .getAttribute('d')
      .match(/-?\d+(?:\.\d+)?/g)
      .map(Number),
  }))
  return Array.from({ length: facets.length / 4 }, (_, i) => facets.slice(i * 4, i * 4 + 4))
}
const poses = Object.keys(frames)
  .sort()
  .map((key) => stones(frames[key]))

// Keep a workspace on its original side. After a merge the outer stone
// fills the empty inner slot, without changing its color.
function layout(active) {
  const sides = [[], []]
  for (const name of active.slice(1)) sides[jobs[name].pigment % 2].push(name)
  const mirror = sides[0].length > sides[1].length
  const slots = [sides[1], sides[0]]
  if (mirror) slots.reverse()
  const order = ['main', slots[0][0], slots[1][0], slots[0][1], slots[1][1]]
  const layout = {}
  poses[active.length - 1].forEach((piece, i) => {
    const name = order[i]
    layout[name] = piece.map(({ points }, j) => ({
      points: points.map((v, k) => (mirror && i && k % 2 === 0 ? 120 - v : v)),
      fill: poses[4][jobs[name].pigment][j].fill,
    }))
  })
  return layout
}
// The hero shows the logo. Its side stones are no one's workspace, and drain
// into the center on the way to the first example.
const [main, left, right] = stones(logo)
const layouts = story.map((step) => (step.hero ? { main, left, right } : layout(step.active)))
const mix = (a, b, t) => a + (b - a) * t
const phase = (t, start, end) => {
  const v = Math.max(0, Math.min(1, (t - start) / (end - start)))
  return v * v * (3 - 2 * v)
}

function geometry(position, intro) {
  const i = Math.floor(position)
  const before = layouts[i]
  const after = layouts[Math.ceil(position)]
  const step = story[Math.ceil(position)]
  const t = position - i
  const triangles = []
  const [leaving] = Object.keys(before).filter((name) => !after[name])
  const merging = Boolean(leaving)
  const [, , , , baseX, baseY] = before.main[0].points
  // Draw the center last during a merge. The incoming tip tucks behind it.
  const names = new Set([...Object.keys(before), ...Object.keys(after)])
  if (merging) {
    names.delete('main')
    names.add('main')
  }
  for (const name of names) {
    const added = !before[name]
    const landed = !after[name]
    const piece = before[name] ?? after[name]
    const [tipX, tipY, , , x, y] = piece[0].points
    const length = Math.hypot(tipX - x, tipY - y)
    // Join the feet first. The outside stone (receipts) must drain under
    // search, never travel across it. Hold the other slots until it clears.
    const join = landed ? phase(t, 0, 0.32) : 0
    const drain = landed ? phase(t, 0.15, 0.74) : 0
    const reflow = merging ? phase(t, 0.53, 1) : t
    const birth = intro * (added ? t : landed ? 1 - phase(t, 0, 0.78) : 1)
    const scale = added ? t : 0.68 + 0.32 * intro
    if (drain === 1) continue
    const flash = name === step.expand ? Math.sin(Math.PI * t) * 0.48 : 0
    const transfer = merging && name === 'main' ? [...before[leaving][1].fill, t] : [0, 0, 0, 0]
    piece.forEach(({ points, fill }, j) => {
      const target = after[name]?.[j].points ?? points
      const vertices = []
      for (let k = 0; k < points.length; k += 2) {
        const dx = mix(points[k], target[k], reflow) - x
        const dy = mix(points[k + 1], target[k + 1], reflow) - y
        const foot = landed && dx === 0 && dy === 0
        const pull = foot ? join : drain
        const px = mix(x + dx * scale, baseX, pull)
        const py = mix(y + dy * scale, baseY, pull)
        // A single axial distance keeps the dissolving edge continuous
        // across triangles even as they converge at the common foot.
        const distance = landed
          ? (dx * (tipX - x) + dy * (tipY - y)) / (length * length)
          : Math.hypot(dx, dy) / length
        const color = fill.map((v) => mix(v, 1, flash))
        vertices.push([px, py, ...color, birth, distance, ...transfer])
      }
      triangles.push(vertices[0], vertices[1], vertices[2])
      if (vertices.length === 4) triangles.push(vertices[0], vertices[2], vertices[3])
    })
  }
  return triangles
}

const vertex = `#version 300 es
layout(location=0) in vec2 coord;
layout(location=1) in vec3 color;
layout(location=2) in vec2 progress;
layout(location=3) in vec4 transfer;
out vec4 influx;
out vec2 point;
out vec3 pigment;
out float growth;
out float distanceFromRoot;
void main() {
  influx = transfer;
  point = coord;
  pigment = color;
  growth = progress.x;
  distanceFromRoot = progress.y;
  gl_Position = vec4((coord.x+19.0)/79.0-1.0,1.0-coord.y/62.5,0,1);
}`

function alphabet() {
  const sheet = document.createElement('canvas')
  sheet.width = 32 * 16
  sheet.height = 24
  const ink = sheet.getContext('2d')
  ink.font = '800 23px "JetBrains Mono"'
  ink.textAlign = 'center'
  const chars = ' .,:;-~+!i/|vxtcoasnuY235608#%MW'
  Array.from(chars).forEach((char, i) => ink.fillText(char, i * 16 + 8, 20))
  return sheet
}

function gpu(gl, sheet) {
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
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer())
  for (const [location, size, offset] of [
    [0, 2, 0],
    [1, 3, 2],
    [2, 2, 5],
    [3, 4, 7],
  ]) {
    gl.enableVertexAttribArray(location)
    gl.vertexAttribPointer(location, size, gl.FLOAT, false, 44, offset * 4)
  }
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture())
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, sheet)
  gl.generateMipmap(gl.TEXTURE_2D)
  const uniform = (name) => gl.getUniformLocation(program, name)
  const time = uniform('time'),
    cell = uniform('cell'),
    night = uniform('night'),
    mouse = uniform('pointer')
  let count = 0
  return (vertices, t, size, dark, pointer) => {
    if (vertices) {
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(vertices.flat()), gl.DYNAMIC_DRAW)
      count = vertices.length
    }
    gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.uniform1f(time, t)
    gl.uniform1f(night, Number(dark))
    gl.uniform2f(cell, size * 0.6, size)
    gl.uniform3fv(mouse, pointer)
    gl.drawArrays(gl.TRIANGLES, 0, count)
  }
}

// Canvas fallback for browsers with WebGL disabled. Reuse the same
// triangle stream and alphabet, animating a smaller repeating tile.
function software(canvas, sheet) {
  const ctx = canvas.getContext('2d')
  const tile = document.createElement('canvas')
  tile.width = 320
  tile.height = 480
  const ink = tile.getContext('2d')
  let mesh
  return (vertices, t, size, dark, pointer) => {
    mesh = vertices ?? mesh
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    ctx.save()
    ctx.scale(canvas.width / 158, canvas.height / 125)
    ctx.translate(19, 0)
    for (let i = 0; i < mesh.length; i += 3) {
      const [a, b, c] = mesh.slice(i, i + 3)
      const progress = a[10]
      const pulse = phase(progress, 0.34, 0.56) * (1 - phase(progress, 0.6, 0.96))
      const center = 114 - phase(progress, 0.36, 0.98) * 108
      const color = (amount) =>
        'rgb(' +
        a
          .slice(2, 5)
          .map((v, c) => Math.round(mix(v, a[7 + c], amount) * 255))
          .join(',') +
        ')'
      if (pulse) {
        const tint = ctx.createLinearGradient(0, center + 28, 0, center - 28)
        tint.addColorStop(0, color(0))
        tint.addColorStop(0.5, color(0.78 * pulse))
        tint.addColorStop(1, color(0))
        ctx.fillStyle = tint
      } else ctx.fillStyle = color(0)
      ctx.beginPath()
      ctx.moveTo(a[0], a[1])
      ctx.lineTo(b[0], b[1])
      ctx.lineTo(c[0], c[1])
      ctx.fill()
    }
    ctx.globalCompositeOperation = 'source-atop'
    const x = pointer[2] > 0.1 ? pointer[0] : ((t * 32) % 220) - 50
    const y = pointer[2] > 0.1 ? pointer[1] : 60
    const shine = ctx.createRadialGradient(x, y, 0, x, y, 38)
    shine.addColorStop(0, '#fff9')
    shine.addColorStop(1, '#fff0')
    ctx.fillStyle = shine
    ctx.fillRect(-19, 0, 158, 125)
    ink.clearRect(0, 0, 320, 480)
    for (let j = 0; j < 400; j++) {
      const glyph = Math.floor(19 + 7 * Math.sin(j * 12.4 + t) + 5 * Math.cos(j * 0.32 + t))
      ink.drawImage(sheet, glyph * 16, 0, 16, 24, (j % 20) * 16, Math.floor(j / 20) * 24, 16, 24)
    }
    ctx.globalCompositeOperation = 'destination-in'
    ctx.globalAlpha = dark ? 0.66 : 0.74
    ctx.scale(size / 24, size / 24)
    ctx.fillStyle = ctx.createPattern(tile, 'repeat')
    ctx.fillRect((-19 * 24) / size, 0, (158 * 24) / size, (125 * 24) / size)
    ctx.restore()
  }
}

export function createCrystal(canvas) {
  const sheet = alphabet()
  const gl = canvas.getContext('webgl2', { premultipliedAlpha: false, preserveDrawingBuffer: true })
  let paint = gl ? gpu(gl, sheet) : software(canvas, sheet)
  let previous = -1,
    lastIntro = -1
  // Without this the browser never restores the context.
  canvas.addEventListener('webglcontextlost', (event) => event.preventDefault())
  canvas.addEventListener('webglcontextrestored', () => {
    paint = gpu(gl, sheet)
    previous = -1
  })
  return (position, intro, time, dark, pointer) => {
    const changed = position !== previous || intro !== lastIntro
    const size = ((canvas.clientWidth < 400 ? 4.8 : 6.7) * 158) / canvas.clientWidth
    paint(changed ? geometry(position, intro) : null, time, size, dark, pointer)
    previous = position
    lastIntro = intro
  }
}
