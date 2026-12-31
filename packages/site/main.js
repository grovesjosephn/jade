import { createCrystal } from './crystal.js'
import { createField } from './field.js'

import { jobs, story } from './story.js'
const canvas = document.querySelector('.kite')

const find = (selector) => document.querySelector(selector)
const next = find('#next')
const back = find('#back')
const example = find('.example')
const dialog = find('dialog')
const caption = find('figcaption')
const last = story.length - 1
const ticks = story.slice(1).map(() => {
  const tick = document.createElement('i')
  find('.track').append(tick)
  return tick
})
let index = 0

function tint(element, name) {
  if (!Object.hasOwn(jobs, name)) return
  const job = jobs[name]
  element.style.setProperty('--stone', job.color)
  element.style.setProperty('--workspace', job.light)
  element.style.setProperty('--workspace-dark', job.dark)
}

// Only explicitly marked names are code in prose. Keep natural uses of
// words such as “nearby” in the surrounding typeface.
function description(text) {
  return text.split('`').map((part, i) => {
    if (i % 2 === 0) return part
    const code = document.createElement('code')
    code.textContent = part
    tint(code, part)
    return code
  })
}

function terminalLine(text) {
  return text.split(/(\b[a-z]+\b)/).map((part) => {
    if (!Object.hasOwn(jobs, part)) return part
    const name = document.createElement('span')
    name.textContent = part
    tint(name, part)
    return name
  })
}

// `index` and the crystal change at once; the text follows, in a view transition
// where the browser has them.
let running
function showStep(target) {
  const replay = target === 1 && index === last
  const forward = replay || target > index
  index = target
  if (replay) position = index
  animateTo(index)
  if (!document.startViewTransition || still.matches) return showText()
  document.documentElement.dataset.direction = forward ? 'forward' : 'back'
  running = document.startViewTransition(showText)
  // A newer step skips this one, which rejects `ready`.
  running.ready.catch(() => {})
}

function showText() {
  const focused = document.activeElement
  const step = story[index]
  // The hero hides the terminal but keeps its space, filled as for the first
  // example, so the layout does not move between the two.
  const shown = step.hero ? story[1] : step
  stage.classList.toggle('intro', Boolean(step.hero))
  find('#step').textContent = String(index).padStart(2, '0') + ' / ' + last
  find('#chapter').textContent = step.chapter
  find('h1').textContent = step.title
  find('.lede').replaceChildren(...description(step.text))
  find('#command').replaceChildren(...terminalLine(shown.command))
  find('#result').replaceChildren(...terminalLine(shown.result))
  next.textContent = index === last ? 'Replay ↻' : 'Next →'
  find('.hint').textContent = index === last ? 'Scroll up to revisit ↑' : 'Scroll to explore ↓'
  ticks.forEach((tick, i) => tick.classList.toggle('filled', i < index))
  caption.replaceChildren(
    ...step.active.map((name) => {
      const label = document.createElement('span')
      tint(label, name)
      // Its own name, so a label that stays glides to its new place.
      label.style.viewTransitionName = 'stone-' + name
      label.textContent = name
      return label
    }),
  )
  // A button that is being hidden hands its focus on. `inert` rules it out at
  // once, while it is still fading.
  const lost = step.hero ? focused === back || focused === next : focused.closest('.start')
  back.inert = next.inert = Boolean(step.hero)
  if (lost) (step.hero ? example : next).focus({ preventScroll: true })
  refresh()
}

function openInstall() {
  // The snapshots would paint over the dialog.
  running?.skipTransition()
  dialog.showModal()
}

function move(direction) {
  const target = index + direction
  if (target >= 0 && target < story.length) showStep(target)
}
next.onclick = () => showStep(index === last ? 1 : index + 1)
back.onclick = () => move(-1)
example.onclick = () => move(1)
for (const button of document.querySelectorAll('[aria-haspopup="dialog"]'))
  button.onclick = openInstall

// A snapshotted element takes no clicks: they land on the column around it. Pass
// them on, so the hero's buttons work while they are still arriving.
const copy = find('.copy')
copy.addEventListener('click', ({ target, clientX: x, clientY: y }) => {
  if (target !== copy || !story[index].hero) return
  for (const button of copy.querySelectorAll('.start button')) {
    const box = button.getBoundingClientRect()
    if (x >= box.left && x <= box.right && y >= box.top && y <= box.bottom) button.click()
  }
})

window.addEventListener('keydown', (event) => {
  if (dialog.open || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
  const direction = { ArrowDown: 1, ArrowRight: 1, PageDown: 1, ArrowUp: -1, ArrowLeft: -1, PageUp: -1 }[
    event.key
  ]
  if (direction && (event.key.endsWith('Left') || event.key.endsWith('Right') || canPage(direction))) {
    event.preventDefault()
    move(direction)
  }
})

// Let zoomed or short viewports scroll through their content before paging.
function canPage(direction) {
  const root = document.scrollingElement
  return direction > 0
    ? root.scrollTop + root.clientHeight >= root.scrollHeight - 2
    : root.scrollTop <= 2
}

let travel = 0
let lastWheel = -Infinity
let lastPage = -Infinity
let lastDirection = 0
window.addEventListener(
  'wheel',
  (event) => {
    if (dialog.open || event.ctrlKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return
    const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? innerHeight : 1)
    if (!canPage(Math.sign(delta))) return
    const now = performance.now()
    const gap = now - lastWheel
    lastWheel = now
    const direction = Math.sign(delta)
    if (gap > 140 || Math.sign(travel) !== Math.sign(delta)) travel = 0
    // Ignore the inertial tail of a trackpad gesture.
    if (direction === lastDirection && (now - lastPage < 380 || gap < 110)) return
    travel += delta
    if (Math.abs(travel) >= 32) {
      move(Math.sign(delta))
      lastPage = now
      travel = 0
      lastDirection = direction
    }
  },
  { passive: true },
)

let touch
window.addEventListener(
  'touchstart',
  (event) => {
    touch = null
    if (dialog.open || event.touches.length !== 1) return
    const { clientX: x, clientY: y } = event.touches[0]
    touch = { x, y, up: canPage(1), down: canPage(-1) }
  },
  { passive: true },
)
window.addEventListener('touchend', (event) => {
  if (!touch || dialog.open || event.touches.length) return
  const dx = touch.x - event.changedTouches[0].clientX
  const dy = touch.y - event.changedTouches[0].clientY
  if (Math.abs(dy) > Math.max(42, Math.abs(dx)) && (dy > 0 ? touch.up : touch.down)) move(Math.sign(dy))
  touch = null
})
const still = matchMedia('(prefers-reduced-motion: reduce)')
const dark = matchMedia('(prefers-color-scheme: dark)')
let position = 0
let transition
let refresh = () => {}

function animateTo(target) {
  const merging = story[Math.ceil(Math.max(target, position))]?.land
  const duration = Math.min(1600, Math.abs(target - position) * (merging ? 1350 : 1050))
  transition = duration ? { from: position, target, duration, start: performance.now() } : null
  refresh()
}

const clamp = (v, a, b) => Math.min(b, Math.max(a, v))
const stage = document.querySelector('.stage')
const pointer = { x: 0, y: 0, tx: 0, ty: 0, power: 0, over: false }

stage.addEventListener('pointermove', (event) => {
  if (event.pointerType === 'touch') return
  const box = stage.getBoundingClientRect()
  pointer.tx = event.clientX - box.left
  pointer.ty = event.clientY - box.top
  // Coming in, the light starts under the pointer instead of crossing the page to it.
  if (!pointer.over && pointer.power < 0.05) {
    pointer.x = pointer.tx
    pointer.y = pointer.ty
  }
  pointer.over = true
})
stage.addEventListener('pointerleave', () => {
  pointer.over = false
})

showText()
document.fonts.load('800 14px "JetBrains Mono"').then(() => {
  const background = find('.field')
  const field = createField(background)
  let drawCrystal = () => {}
  try {
    drawCrystal = createCrystal(canvas)
  } catch (error) {
    console.warn('The crystal could not start.', error)
  }
  const started = performance.now()
  let last = 0
  let visible = true
  let frame
  const ease = (t) => t * t * (3 - 2 * t)

  function render(now) {
    const elapsed = (now - started) / 1000
    const time = still.matches ? 3.3 : elapsed + 1.5
    if (transition) {
      const { from, target, duration, start } = transition
      const t = still.matches ? 1 : clamp((now - start) / duration, 0, 1)
      position = t === 1 ? target : from + (target - from) * ease(t)
      if (t === 1) transition = null
    }
    const dt = clamp((now - last) / 1000, 0, 0.1)
    const follow = 1 - Math.exp(-dt * 9)
    pointer.x += (pointer.tx - pointer.x) * follow
    pointer.y += (pointer.ty - pointer.y) * follow
    pointer.power += ((pointer.over ? 1 : 0) - pointer.power) * (1 - Math.exp(-dt * 5))
    field.draw(time, dt, pointer, still.matches)
    const box = canvas.getBoundingClientRect()
    const area = stage.getBoundingClientRect()
    const mouse = [
      ((pointer.x + area.left - box.left) / box.width) * 158 - 19,
      ((pointer.y + area.top - box.top) / box.height) * 125,
      still.matches ? 0 : pointer.power,
    ]
    const intro = still.matches ? 1 : ease(clamp(elapsed / 1.25, 0, 1))
    drawCrystal(position, intro, time, dark.matches, mouse)
    last = now
  }

  function tick(now) {
    frame = null
    if (!visible || still.matches) return
    if (!field.capped || now - last >= 32) render(now)
    frame = requestAnimationFrame(tick)
  }
  const repaint = () => {
    render(performance.now())
    if (!frame && visible && !still.matches) frame = requestAnimationFrame(tick)
  }
  refresh = () => {
    const dpr = Math.min(2, devicePixelRatio)
    const width = Math.round(canvas.clientWidth * dpr)
    const height = Math.round(canvas.clientHeight * dpr)
    // Setting a size clears the canvas, even when it is the same size.
    if (canvas.width !== width) canvas.width = width
    if (canvas.height !== height) canvas.height = height
    field.fit(dpr, !still.matches)
    repaint()
  }
  dark.addEventListener('change', repaint)
  still.addEventListener('change', repaint)
  canvas.addEventListener('webglcontextrestored', repaint)
  background.addEventListener('webglcontextrestored', repaint)
  // Text can move without the stage changing size when its own font arrives.
  document.fonts.addEventListener('loadingdone', () => refresh())
  const observer = new ResizeObserver(refresh)
  observer.observe(canvas)
  observer.observe(stage)
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting
    if (visible) repaint()
  }).observe(stage)
  refresh()
})
