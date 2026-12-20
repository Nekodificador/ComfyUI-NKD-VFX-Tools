/**
 * 😺NKD Preview 3D — ComfyUI extension entry.
 *
 * The viewport renders in the browser, so the export is captured here at prompt time
 * and uploaded to temp; `viewport` carries the paths to the backend. ComfyUI awaits
 * widget.serializeValue, which is what makes an async capture possible at all.
 */
// @ts-ignore — resolved by ComfyUI at runtime, external in the build
import { app as comfyApp } from '../../scripts/app.js'
// @ts-ignore
import { api } from '../../scripts/api.js'
import { createApp, h, reactive } from 'vue'

import Preview3DWidget from './Preview3DWidget.vue'
import { openNkdModal, nkdPopOut, ensureNkdModalStyles, type NkdModal, type NkdPopOut } from './nkd_modal'

const NODE_NAME = 'NKDPreview3D'
const EXT_NAME = 'NKD.Preview3D.Vue'
const EVENT_SCENE = 'nkd-preview3d-scene'
// The node blocks on this until the viewport has rendered the model it just pushed.
const CAPTURE_ROUTE = '/nkd/vfx/preview3d/capture'

// Version stamp: printed once at load so a cached stale bundle is immediately visible.
const REV = 'rev 2026-07-31 (pop-out viewer; auto-smooth normals; depth controls in the viewport)'
console.log(`[NKD Preview 3D] ${REV}`)

const VIEW_W = 360
// Node body reaches a touch past the content — the canvas renderer reserves the widget
// row slightly short and would clip the viewport's bottom border otherwise.
const ROW_SAFETY = 2

/**
 * Right button with a modifier over the viewer belongs to the viewer (Alt+right erases the 3D
 * mask, right drag orbits). Extensions that read right-drags on nodes (NodeWrangler: Alt/Ctrl/
 * Shift + right) listen on window in the capture phase and kill the event before it reaches us.
 * These two run first because they are added at import time, and extensions add theirs in
 * setup(), which only runs once every extension has been imported: the button is hidden from
 * window-phase listeners while the event is over a viewer, and given back on the way down at
 * document, before any element listener — ours included — reads it.
 * ponytail: relies on import-before-setup ordering; a listener another extension adds at its
 * own import time, before ours, would still see the click.
 */
window.addEventListener('pointerdown', (e) => {
  if (e.button === 2 && (e.target as Element | null)?.closest?.('.nkd-p3d .nkd-view')) {
    Object.defineProperty(e, 'button', { value: -1, configurable: true })
  }
}, true)
document.addEventListener('pointerdown', (e) => {
  if (Object.prototype.hasOwnProperty.call(e, 'button')) delete (e as any).button
}, true)

/**
 * Width keeper ported verbatim from NKD Sigmas Curve (proven on the classic renderer):
 * the host can collapse or balloon on selection/re-layout, and node.size[0] is the one
 * reference that survives. Height needs no keeper — it is deterministic (see below).
 */
function keepDomWidgetSized(node: any, container: HTMLElement, active: () => boolean): () => void {
  const MAX_MARGIN = 40
  let enforcingW = false
  let goodMargin = 15
  const vueMode = () => !!(window as any).LiteGraph?.vueNodesMode
  const clamp = () => {
    if (enforcingW) return
    // Out in the viewer the parent is the modal, not the node: nothing to keep in step.
    if (!active()) { if (container.style.width) container.style.width = ''; return }
    if (vueMode()) { if (container.style.width) container.style.width = ''; return }
    const nodeW = node.size?.[0]; if (!nodeW) return
    const host = container.parentElement
    const hostW = host ? host.clientWidth : 0
    const broken = hostW > 0 && (hostW > nodeW * 1.2 || hostW < nodeW * 0.7)
    if (!broken) {
      if (container.style.width) { enforcingW = true; container.style.width = ''; requestAnimationFrame(() => { enforcingW = false }) }
      const cw = container.clientWidth
      if (cw > 0 && cw <= nodeW && cw >= nodeW - MAX_MARGIN) goodMargin = nodeW - cw
      return
    }
    const ref = Math.round(nodeW - goodMargin)
    if (ref > 0 && Math.abs(container.clientWidth - ref) > 2) {
      enforcingW = true; container.style.boxSizing = 'border-box'; container.style.width = ref + 'px'
      requestAnimationFrame(() => { enforcingW = false })
    }
  }
  clamp()
  const ro = new ResizeObserver(clamp)
  ro.observe(container)
  const origResize = node.onResize
  node.onResize = function () { origResize?.apply(this, arguments); clamp() }
  const iv = window.setInterval(clamp, 250)
  return () => { ro.disconnect(); clearInterval(iv) }
}


// djb2 over the bytes — cheap, good enough to tell two renders apart. Length is mixed in to
// shrink the already-tiny collision chance. Not crypto.subtle: it only exists on https or
// localhost, and ComfyUI is often opened over the LAN.
function hashBytes(b: Uint8Array): string {
  let h = 5381
  for (let i = 0; i < b.length; i++) h = ((h << 5) + h + b[i]) | 0
  return `${b.length}:${h >>> 0}`
}

// Whether this server answers on the capture route. Only a yes is kept: the backend waits for
// the capture when told so, and it must never wait for a route that is not there.
let routeAnswers = false
async function canAnswer(): Promise<boolean> {
  if (routeAnswers) return true
  try {
    const resp = await api.fetchApi(CAPTURE_ROUTE, { cache: 'no-store' })
    routeAnswers = resp.ok && (await resp.json())?.ok === true
  } catch { /* no such route, or a page instead of it */ }
  return routeAnswers
}

/** The node's `ui` output as the payload loadScene takes. */
function scenePayload(output: any) {
  const scene = output.nkd_scene[0]
  const mask3d = output.nkd_mask3d?.[0]
  return {
    ...scene,
    model: output.nkd_model?.[0] ?? null,
    bg_image: output.nkd_bg?.[0] ?? null,
    scene_depth: output.nkd_scene_depth?.[0] ?? null,
    mask3d: mask3d ? { ...mask3d, count: scene.mask3d_count } : null,
  }
}

async function uploadShot(shot: any, scene: string, live: boolean) {
  const [image, object, depth, lineart, paint_mask, mask3dImage, slice] = await Promise.all([
    uploadTempImage(shot.scene, 'scene'),
    uploadTempImage(shot.object, 'scene_object'),
    uploadTempImage(shot.depth, 'scene_depth'),
    uploadTempImage(shot.lineart, 'scene_lineart'),
    shot.paintMask ? uploadTempImage(shot.paintMask, 'scene_paintmask') : Promise.resolve(undefined),
    shot.mask3d ? uploadTempImage(shot.mask3d.data, 'scene_mask3d') : Promise.resolve(undefined),
    shot.slice ? uploadTempImage(shot.slice, 'scene_slice') : Promise.resolve(undefined),
  ])
  const out: any = { image, object, depth, lineart, camera_info: shot.camera_info, scene, live }
  if (paint_mask) out.paint_mask = paint_mask
  if (slice) out.slice = slice
  if (mask3dImage) out.mask3d = { image: mask3dImage, count: shot.mask3d.count }
  return JSON.stringify(out)
}

async function uploadTempImage(png: Blob | string, prefix: string) {
  const blob = typeof png === 'string' ? await fetch(png).then((r) => r.blob()) : png
  const name = `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.png`
  const body = new FormData()
  body.append('image', new File([blob], name, { type: 'image/png' }))
  body.append('subfolder', 'nkd_threed')
  body.append('type', 'temp')
  const resp = await api.fetchApi('/upload/image', { method: 'POST', body })
  if (resp.status !== 200) throw new Error(`upload failed: ${resp.status} ${resp.statusText}`)
  const data = await resp.json()
  return `nkd_threed/${data.name} [temp]`
}

comfyApp.registerExtension({
  name: EXT_NAME,
  async beforeRegisterNodeDef(nodeType: any, nodeData: any) {
    if (nodeData.name !== NODE_NAME) return
    // Node defs get re-registered within a session (Manager & co. re-run
    // registerNodesFromDefs), and each pass wraps this same prototype again.
    // Stacked wraps mount one viewport per wrap; the orphan keeps its WebGL
    // loop alive as a frozen ghost that ignores the node. Measured: 1 node,
    // 2 mounted viewers, 1 survivor after node removal.
    if (nodeType.prototype.__nkdP3dWrapped) return
    nodeType.prototype.__nkdP3dWrapped = true

    const origCreated = nodeType.prototype.onNodeCreated
    nodeType.prototype.onNodeCreated = function () {
      const result = origCreated?.apply(this, arguments)
      const node = this

      // Natural height: the content resolves its own height from width×aspect (CSS
      // aspect-ratio), and the node reserves the SAME amount by formula. No height is
      // handed down through the host chain — the link that breaks in the wild.
      const container = document.createElement('div')
      container.style.cssText = 'width:100%;box-sizing:border-box;overflow:hidden;'

      // LiteGraph widgets are plain objects — Vue can't observe them. Mirror width/height
      // into a reactive object so the viewport's aspect tracks them, and what you frame
      // here is what gets exported.
      const aspect = reactive({ w: 4, h: 3 })
      const readAspect = () => {
        const w = Number(node.widgets?.find((x: any) => x.name === 'width')?.value)
        const h = Number(node.widgets?.find((x: any) => x.name === 'height')?.value)
        if (w > 0 && h > 0 && (aspect.w !== w || aspect.h !== h)) {
          aspect.w = w
          aspect.h = h
          // The reserve formula just changed — re-lock the node height to it.
          node.setSize([node.size[0], node.computeSize()[1]])
          node.setDirtyCanvas(true, true)
        }
      }

      // Auto Z writes the fitted anchors into the node's own widgets, the same fold-back
      // path width/height use — what you see in the node is what the next run executes.
      const setWidget = (name: string, value: unknown) => {
        const w = node.widgets?.find((x: any) => x.name === name)
        if (w) w.value = value
      }
      // Writes go through the pop-out guard while the viewer is open (nkd_modal's nkdPopOut):
      // a widget write pulls the container back into the node, and taking it back mid-drag
      // would drop the drag — so with a button down they are held and land on release.
      const writeWidget = (name: string, value: unknown) => {
        const write = () => { setWidget(name, value); node.setDirtyCanvas(true, true) }
        if (pop) pop.write(name, write); else write()
      }
      const onCalibrated = (near: number, far: number) => {
        writeWidget('scene_depth_near', near)
        writeWidget('scene_depth_far', far)
      }
      // Same fold-back for the depth controls that moved into the viewport: the widget stays
      // the persisted value and what the next run executes, it just has no row on the node.
      const onWidget = writeWidget
      // ── Pop-out ────────────────────────────────────────────────────────────────────
      // ONE live instance, moved. Verified with a probe before building on it: re-parenting
      // the mount container with appendChild keeps the WebGL context (never lost), the loaded
      // scene and the camera, and an orbit right after the move stays finite. A second
      // renderer would mean reloading the model and two copies of every setting to keep in
      // sync — the failure mode this pack keeps designing away from.
      // NOTE this is NOT Vue's <Teleport>: teleporting the component's own root while the app
      // stays mounted elsewhere is what broke fSpy's fullscreen. Moving the whole mount
      // container is a different operation, and it holds.
      let modal: NkdModal | null = null
      let pop: NkdPopOut | null = null
      const popOut = () => {
        if (modal) return
        modal = openNkdModal({
          title: '😺 NKD Preview 3D',
          hint: 'same scene as the node — press ? for the shortcuts',
          onClose: () => {
            // Put the viewport back before anything else: the node is left with a hole
            // otherwise, and the widget's height is still reserved for it.
            pop?.restore()
            pop = null
            modal = null   // cleared BEFORE the re-measure, which is a no-op while it is set
            vp()?.setPopped(false)
            requestAnimationFrame(() => { remeasureChrome(); node.setDirtyCanvas(true, true) })
          },
        })
        // In the node the height comes from width×aspect; in the modal it fills the body. The
        // guard moves it, leaves a placeholder in the node's row, and keeps it in the viewer.
        pop = nkdPopOut(modal, container, {
          placeholder: 'Open in the viewer — close it to come back',
          onReclaim: () => { vp()?.forceResize() },
        })
        vp()?.setPopped(true)
      }

      // The pill and the status line on the node are the shared kit's, whose stylesheet is
      // otherwise only injected when a modal opens — and the node is drawn long before that.
      ensureNkdModalStyles()
      const vueApp = createApp({
        render: () => h(Preview3DWidget, {
          ref: 'vp', apiBase: api.apiURL(''), aspect, onCalibrated, onWidget, onPopout: popOut,
        }),
      })
      const mounted: any = vueApp.mount(container)
      const vp = () => mounted.$refs.vp

      // The depth range, the invert flag and the map's space are edited in the viewport's Depth
      // tab — live, against the preview. Nothing in the graph produces those numbers, so the
      // rows on the node were duplicate controls with no upstream: hide them and leave the node
      // to what you actually wire, width and height. The widgets still hold and serialise the
      // value; the viewport writes them through onWidget/onCalibrated.
      for (const name of ['scene_depth_invert', 'scene_depth_near', 'scene_depth_far',
                          'scene_depth_space']) {
        const w = node.widgets?.find((x: any) => x.name === name)
        if (!w) continue
        w.type = 'hidden'
        w.hidden = true // the Vue renderer keys off .hidden, not .type
        w.computedHeight = 0
        w.computeSize = () => [0, -4]
        // Drop the phantom socket too, but never one that is already wired — an existing
        // graph driving these from a math node would lose the link on load.
        const i = node.inputs?.findIndex((inp: any) => inp.name === name)
        if (i !== undefined && i >= 0 && !node.inputs[i].link) node.removeInput(i)
      }

      // The viewport channel is internal plumbing — never show it as a text box.
      const viewportWidget = node.widgets?.find((w: any) => w.name === 'viewport')
      if (viewportWidget) {
        viewportWidget.type = 'hidden'
        // The Vue widget renderer keys off .hidden, not .type — without it the widget
        // still paints as a single-line text box full of capture JSON (Sigmas pattern).
        viewportWidget.hidden = true
        viewportWidget.computedHeight = 0
        viewportWidget.computeSize = () => [0, -4]
        // If the def declared it multiline (older defs), the widget is a DOM textarea whose
        // ELEMENT outlives every layout-level hiding above and renders as a tall solid
        // column below the node — THE ghost column. Kill the element itself.
        if (viewportWidget.element?.style) viewportWidget.element.style.display = 'none'
        // socketless=True is not honored by the V3 frontend: it still creates a phantom
        // STRING input socket for the widget. Remove it (Sigmas pattern).
        const vpIdx = node.inputs?.findIndex((inp: any) => inp.name === 'viewport')
        if (vpIdx !== undefined && vpIdx >= 0) node.removeInput(vpIdx)

        // Stable when the render is unchanged: uploads produce unique filenames, so
        // re-capturing every queue makes `viewport` differ each time and the node (plus
        // everything downstream — a seed-locked sampler included) re-runs for nothing. We
        // hash the rendered pixels + camera + size; an identical render returns the SAME
        // paths, so ComfyUI sees unchanged inputs and caches instead of re-executing.
        viewportWidget.serializeValue = async () => {
          const api_ = vp()
          if (!api_) return lastValue
          pop?.flush() // a queue fired mid-drag still runs with what the viewer shows
          await loading // a scene on its way in belongs in this capture
          const live = await canAnswer()
          const width = node.widgets?.find((w: any) => w.name === 'width')?.value ?? 1024
          const height = node.widgets?.find((w: any) => w.name === 'height')?.value ?? 1024
          try {
            return await takeShot(width, height, live)
          } catch (e) {
            console.error('[NKD Preview 3D] capture failed:', e)
            // Keep the last good render rather than dropping to no-capture.
            return lastValue || (live ? '{"live":true}' : '')
          }
        }
      }

      // Sigmas Curve architecture: the widget's height is a FORMULA (node width × the
      // export aspect + measured chrome), reported identically through min/max/height so
      // litegraph reserves exactly that. The content resolves the same height naturally
      // from CSS (width:100% + aspect-ratio), so node and content agree by construction —
      // nothing depends on the host handing a height down, which is the chain that broke.
      // chromeH = the status line + border; measured from the real DOM.
      let chromeH = 28 // the status line's CSS height + border, until the first measure
      // The picture is as wide as the WIDGET, not the node: the frontend insets a widget from
      // the node's edges, and reserving for the full node width left an empty band under the
      // viewer — (inset × aspect) px, so the taller the format the bigger the gap (measured on
      // a 1018×851 node: 24 px of inset became 20 px of nothing, plus the old 8 px of safety).
      // The real width is read off the container; before it has one, and while it is away in
      // the viewer, the last known width (or the node's, less a typical inset) stands in.
      let widgetW = 0
      const viewWidth = () => {
        const cw = modal ? 0 : container.clientWidth
        if (cw > 0) widgetW = cw
        return (widgetW || Math.max(1, (node.size?.[0] || VIEW_W) - 24)) - 2   // less the 1px border each side
      }
      const widgetHeight = () =>
        Math.round((viewWidth() * aspect.h) / aspect.w) + chromeH + ROW_SAFETY

      // IMPORTANT: do NOT set domWidget.computeSize — _arrangeWidgets calls it with zero
      // args; without it the layouter falls through to computeLayoutSize, which reads
      // these three options. (Same trap Sigmas Curve documents.)
      const domWidget = node.addDOMWidget('nkd_p3d_view', 'NKD_PREVIEW_3D', container, {
        getValue: () => (vp() ? vp().serialise() : ''),
        setValue: (v: string) => vp()?.deserialise(v),
        serialize: false,
        hideOnZoom: false,
        getMinHeight: widgetHeight,
        getMaxHeight: widgetHeight,
        getHeight: widgetHeight,
        // Diagnosis tap (localStorage.nkdP3dDebug='1'): logs only when the numbers move.
        onDraw: (w: any) => {
          if (localStorage.getItem('nkdP3dDebug') !== '1') return
          const host = container.parentElement
          const inner = container.firstElementChild as HTMLElement | null
          const line = `formula=${widgetHeight()} alloc=${w?.computedHeight} nodeH=${node.size?.[1]} host=${host?.clientHeight} container=${container.clientHeight} inner=${inner?.offsetHeight}`
          if (line !== (node as any).__nkdDbg) {
            ;(node as any).__nkdDbg = line
            console.log('[NKD P3D]', line)
          }
        },
      })

      const unclamp = keepDomWidgetSized(node, container, () => !modal)

      // Lock the node's height to the formula on every resize: the user drives the
      // width, the height follows. This is what keeps the border wrapping the content.
      const origResize = node.onResize
      node.onResize = function (size: number[]) {
        origResize?.apply(this, arguments)
        if (size[0] < VIEW_W) size[0] = VIEW_W
        size[1] = this.computeSize(size[0])[1]
      }

      // Safety net: node.computeSize() never reports less than the widget needs. Call
      // the original with NO args — newer LiteGraph's computeSize(out?) takes an output
      // array, not a width.
      const computeSizeFn = node.computeSize  // captured before it is replaced below
      const origComputeSize = () => computeSizeFn.call(node)
      node.computeSize = function (): [number, number] {
        const sz: [number, number] = origComputeSize()
        const needed = widgetHeight()
        // Everything above the DOM widget (slots + plain widgets) is sz[1] minus what
        // computeLayoutSize reserved for us — but simplest proven floor: never less
        // than the formula itself.
        if (sz[1] < needed) sz[1] = needed
        return sz
      }

      // Measure the real chrome (toolbar + panel + border) and re-lock the node height
      // when it changes — e.g. the Light panel opening/closing. offsetHeight, not
      // getBoundingClientRect: the latter includes the canvas zoom transform.
      const remeasureChrome = () => {
        // Popped out, the panels are a full-height sidebar in the modal. Measuring THAT and
        // feeding it to the node's height formula would inflate the node to the modal's size
        // while its row is showing a placeholder. The node keeps the height it had.
        if (modal) return
        // Modal-first: on the node the only chrome is the status line under the view (every
        // control lives in the viewer), so this settles once and the node stops resizing.
        const line = container.querySelector('.nkd-ui-line') as HTMLElement | null
        const measured = (line?.offsetHeight ?? 0) + 2
        // The height follows the widget's width, so a change of width is a re-lock moment too
        // (and the first time the container gets a width at all is one of them).
        const cw = container.clientWidth
        const widthMoved = cw > 0 && cw !== widgetW
        if ((line && measured > 2 && measured !== chromeH) || widthMoved) {
          if (line && measured > 2) chromeH = measured
          node.setSize([node.size[0], node.computeSize()[1]])
          node.setDirtyCanvas(true, true)
        }
      }
      // The container's natural height changes when the panel toggles or the aspect
      // changes — both are re-measure moments. Quiet once sizes settle (no feedback:
      // setSize never changes the container's natural height).
      const chromeRO = new ResizeObserver(remeasureChrome)
      chromeRO.observe(container)
      // The host pins the container's height to the allocation, so a panel toggle only
      // grows the INNER element — watch it too or the toggle never re-measures and the
      // viewport sits clipped until a manual node resize.
      if (container.firstElementChild) chromeRO.observe(container.firstElementChild)

      requestAnimationFrame(() => {
        remeasureChrome()
        node.setSize([node.size[0], node.computeSize()[1]])
        node.setDirtyCanvas(true, true)
      })
      // The backend pushes the resolved scene on execute. node.id is -1 until the graph
      // assigns it, so it must be read at event time, never captured now.
      // Shared by the two things that capture: the prompt serialiser and the post-load
      // capture the backend waits on. One cache, so an unchanged render yields the SAME
      // uploaded paths whichever of them ran last, and the node stays cached instead of
      // re-executing on every queue.
      let lastRenderHash = ''
      let lastValue = ''
      // The backend's session id. A new one means it restarted and temp was wiped, so
      // every path in the cache points at a file that no longer exists.
      let lastSession = ''

      // The painted mask is part of the export: a brush stroke has to re-run the node.
      const shotHash = async (shot: any, width: number, height: number) => hashBytes(new Uint8Array(
        await new Blob([`${width}x${height}|${JSON.stringify(shot.camera_info)}|`,
                        loadedScene, '|', shot.scene, shot.object, shot.depth, shot.lineart, shot.paintMask ?? '', '|', shot.slice ?? '']).arrayBuffer()))

      const takeShot = async (width: number, height: number, live: boolean) => {
        const shot = await vp().capture(width, height)
        const hash = await shotHash(shot, width, height)
        // Nothing moved since the last capture → reuse the already-uploaded paths so the
        // widget value is byte-identical and the node stays cached.
        if (hash === lastRenderHash && lastValue) return lastValue
        lastValue = await uploadShot(shot, loadedScene, live)
        lastRenderHash = hash
        return lastValue
      }

      // The id of the scene on screen, sent back with each render so the backend can tell a
      // current one from an old one.
      let loadedScene = ''
      let appliedScene = ''
      let loading: Promise<string> = Promise.resolve('')   // resolves to the error, if any
      const applyScene = (output: any) => {
        const d = scenePayload(output)
        appliedScene = JSON.stringify(output.nkd_scene[0])
        loading = loading.then(async () => {
          let error = ''
          try {
            await vp()?.loadScene(d)
            loadedScene = d.scene_id
          } catch (err: any) {
            error = String(err?.stack || err)
            console.error('[NKD Preview 3D] scene load failed:', err)
            loadedScene = `failed ${Date.now()}`   // never a match, and the next run retries
            appliedScene = ''
          }
          // width/height may arrive over a link, which the viewport cannot resolve before
          // execution — fold back what the backend actually ran with.
          const setW = (name: string, value: number) => {
            const w = node.widgets?.find((x: any) => x.name === name)
            if (w && typeof value === 'number' && w.value !== value) w.value = value
          }
          setW('width', d.width)
          setW('height', d.height)
          // Assigning .value fires no callback, and onDrawBackground never runs under Vue
          // nodes — so a linked width/height would never reach the viewport. Read it here.
          readAspect()
          return error
        })
        return loading
      }

      // The scene also comes with the node's output, which is the only way in when the backend
      // did not wait for a capture, and when the node is served from cache.
      const origExecuted = node.onExecuted
      node.onExecuted = function (output: any) {
        origExecuted?.apply(this, arguments)
        const scene = output?.nkd_scene?.[0]
        if (scene && JSON.stringify(scene) !== appliedScene) void applyScene(output)
      }

      const onScene = async (e: any) => {
        const d = e?.detail
        if (!d || String(d.node_id) !== String(node.id)) return
        // Loading a workflow over another leaves the replaced nodes listening. The first answer
        // wins, so one whose id now belongs to another viewer must keep quiet.
        const current = (comfyApp.rootGraph ?? comfyApp.graph)?.getNodeById?.(node.id)
        if (current && current !== node && current.type === node.type) return
        if (d.session && d.session !== lastSession) {
          lastSession = d.session
          lastRenderHash = ''
          lastValue = ''
        }
        // AWAIT the load: the node is blocked waiting for a capture of THIS model, and
        // capturing before setModel resolves would send back the previous one.
        let error = await applyScene(d.output)
        // Size comes from the payload, not the widgets: it is what the backend actually
        // ran with, links resolved, and it is what the export has to match.
        const { width, height } = d.output.nkd_scene[0]
        let viewport = ''
        try {
          if (vp()) viewport = await takeShot(width, height, true)
          else error = 'viewport not mounted'
        } catch (err: any) {
          error = String(err?.stack || err)
          console.error('[NKD Preview 3D] post-load capture failed:', err)
        }
        // Always answer, even empty: the node is waiting, and a silent failure would
        // cost it the whole timeout before falling back. The error rides along so the
        // server log says WHY a capture came back empty, without opening the console.
        try {
          await api.fetchApi(CAPTURE_ROUTE, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: d.capture_token, viewport, error }),
          })
        } catch (err) {
          console.error('[NKD Preview 3D] could not return the capture:', err)
        }
      }
      api.addEventListener(EVENT_SCENE, onScene)
      // The viewport changed something the node exports (a brush stroke) without a graph
      // edit. Tell the change tracker, or the session draft that a restart restores keeps
      // the state from before it.
      container.addEventListener('nkd-state-changed', () => {
        node.setDirtyCanvas(true, true)
        const tracker = (comfyApp as any).extensionManager?.workflow?.activeWorkflow?.changeTracker
        tracker?.checkState?.()
      })

      // Primary: the widget's own callback, for edits made on the node.
      for (const name of ['width', 'height']) {
        const w = node.widgets?.find((x: any) => x.name === name)
        if (!w) continue
        const origCb = w.callback
        w.callback = function (value: any) {
          const r = origCb?.apply(this, arguments)
          readAspect()
          return r
        }
      }
      // Fallback: a value set programmatically (the backend folding back a linked
      // width/height) fires no callback, so re-read on the canvas frame.
      const origDrawBg = node.onDrawBackground
      node.onDrawBackground = function () {
        origDrawBg?.apply(this, arguments)
        readAspect()
      }

      // First layout: pick up the widgets' aspect and fit the canvas once the host has size.
      requestAnimationFrame(() => { readAspect(); vp()?.forceResize() })

      // onNodeCreated runs before LiteGraph restores saved widget values.
      const origConfigure = node.onConfigure
      node.onConfigure = function () {
        origConfigure?.apply(this, arguments)
        const saved = domWidget?.value
        if (saved) vp()?.deserialise(saved)
        // A saved workflow carries the node's SIZE too, and one saved while the node still had
        // its toolbars is taller than the node needs now: nothing shrank it back, so it loaded
        // with an empty band under the viewer. The height is a formula, never a saved value —
        // re-lock it once the restored width and aspect are in.
        requestAnimationFrame(() => {
          readAspect()
          remeasureChrome()
          node.setSize([node.size[0], node.computeSize()[1]])
          node.setDirtyCanvas(true, true)
        })
      }

      const origRemoved = node.onRemoved
      node.onRemoved = function () {
        api.removeEventListener(EVENT_SCENE, onScene)
        // Deleting the node with the viewer open would otherwise leave an orphan overlay
        // covering the screen with no way to shut it.
        modal?.close()
        unclamp()
        chromeRO.disconnect()
        vp()?.cleanup()
        vueApp.unmount()
        origRemoved?.apply(this, arguments)
      }

      return result
    }
  },
})
