<script setup lang="ts">
/**
 * 😺NKD Preview 3D — WebGL viewport that exports its own render.
 *
 * Deliberately independent of core's Load3D: we own the scene graph so the export
 * path is ours. Notes on the traps this avoids (all measured on core's viewer):
 *  - The background is a screen-space quad in its own scene. Its scale divides by the
 *    canvas size, which is 0 mid-resize, so guard for a non-finite aspect or the plane's
 *    matrix goes NaN and the backdrop corrupts.
 *  - One in-flight model load at a time, tracked by generation. Overlapping loads
 *    dispose each other's texture and leave the scene empty at capture time.
 */
import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { acceptsKey } from './editor_keys'
import { paintKey, nextBrushSize, holdPaintFocus } from './paint_controls'
import { attachFineRange, isFine, FINE_GAIN } from './fine_drag'
import { groundHit, viewZSpan } from './depth_range'
import { smoothNormalsByPosition } from './smooth_normals'
import { objectBase, objPosition, pivotFromGroup, type Quat, type V3 } from './pivot'
import { orthoFrustum, unscaledRect, unzoomedClient } from './view_gizmo'
import { solvePins } from './pin_solver'
import { contactRange, CONTACT_FRAG, CONTACT_FRAG_FIND, CONTACT_FRAG_UNIFORMS } from './contact_shadow'
import { decodeMaskBits, encodeMaskBits, type MaskBlob } from './mask_codec'
import { clampHalf, dragFace, unitFaces } from './crop_volume'
import { clipPlanesFor, FLOOR_HALF_SPACE, sliceDistances, sliceIsWhole } from './clip_planes'
import { AUX_FRAG, AUX_VERT, COMPOSITE_FRAG, COMPOSITE_VERT, edgeThresholds } from './ghost_edges'
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js'
import { ViewHelper } from 'three/examples/jsm/helpers/ViewHelper.js'
import { RectAreaLightUniformsLib } from 'three/examples/jsm/lights/RectAreaLightUniformsLib.js'
import { RectAreaLightHelper } from 'three/examples/jsm/helpers/RectAreaLightHelper.js'
import EdgeRuler from './components/EdgeRuler.vue'
import type { RulerScale } from './ruler'
import { computed, defineComponent, h, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from 'vue'

// Scrub-drag number field, the only control that works on a LiteGraph canvas: HORIZONTAL
// drag to change (vertical sliders fight the canvas), Shift while dragging = ×0.1 fine
// (the Blender/Comfy convention), plain click = type the exact value.
const DragNumber = defineComponent({
  props: {
    modelValue: { type: Number, required: true },
    step: { type: Number, default: 0.01 }, // units per dragged pixel
    min: { type: Number, default: -Infinity },
    max: { type: Number, default: Infinity },
    decimals: { type: Number, default: 2 },
    resetTo: { type: Number, default: null }, // when set, a ↺ appears while the value differs
  },
  emits: ['update:modelValue'],
  setup(p, { emit }) {
    const editing = ref(false)
    const text = ref('')
    let lastX = 0
    let cur = 0 // internal accumulator: the prop lags a tick behind emits mid-drag
    let moved = false
    const clamp = (v: number) => Math.min(p.max, Math.max(p.min, v))
    const commit = () => {
      const v = parseFloat(text.value.replace(',', '.'))
      if (Number.isFinite(v)) emit('update:modelValue', clamp(v))
      editing.value = false
    }
    const onDown = (e: PointerEvent) => {
      ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
      lastX = e.clientX
      cur = p.modelValue
      moved = false
    }
    const onMove = (e: PointerEvent) => {
      if (!(e.buttons & 1)) return
      const dx = e.clientX - lastX
      if (!moved && Math.abs(e.clientX - lastX) < 3) return
      lastX = e.clientX
      moved = true
      // Incremental, not from-drag-start: toggling Shift mid-drag must not jump.
      cur = clamp(cur + dx * p.step * (e.shiftKey ? 0.1 : 1))
      emit('update:modelValue', cur)
    }
    const onUp = () => {
      if (moved) return
      text.value = String(+p.modelValue.toFixed(6))
      editing.value = true
    }
    return () =>
      editing.value
        ? h('input', {
            class: 'nkd-drag nkd-drag-edit',
            value: text.value,
            onInput: (e: Event) => (text.value = (e.target as HTMLInputElement).value),
            onBlur: commit,
            onKeydown: (e: KeyboardEvent) => {
              if (e.key === 'Enter') commit()
              if (e.key === 'Escape') editing.value = false
              e.stopPropagation() // keep typing away from ComfyUI's shortcuts
            },
            onVnodeMounted: (vn: any) => {
              vn.el.focus()
              vn.el.select()
            },
          })
        : h(
            'div',
            { class: 'nkd-drag', onPointerdown: onDown, onPointermove: onMove, onPointerup: onUp },
            [
              Number.isFinite(p.modelValue) ? p.modelValue.toFixed(p.decimals) : '0',
              p.resetTo != null && p.modelValue !== p.resetTo
                ? h('i', {
                    class: 'pi pi-replay nkd-drag-reset',
                    title: 'Reset',
                    // stopPropagation so the reset click doesn't start a scrub-drag or open edit.
                    onPointerdown: (e: PointerEvent) => {
                      e.stopPropagation()
                      e.preventDefault()
                      emit('update:modelValue', clamp(p.resetTo as number))
                    },
                  })
                : null,
            ]
          )
  },
})

/**
 * `aspect` is a reactive object, not a plain prop: it mirrors the width/height LiteGraph
 * widgets, which Vue cannot observe on their own. The viewport tracks it so what you see
 * framed here is what capture() exports.
 */
const props = defineProps<{ apiBase: string; aspect: { w: number; h: number } }>()
// `widget` is the generic fold-back channel: the viewport owns these controls now, and the
// node's widget is where the value persists and what the next run executes.
const emit = defineEmits<{
  calibrated: [near: number, far: number]
  widget: [name: string, value: unknown]
  popout: []
}>()

const host = ref<HTMLDivElement | null>(null)
// Popped out into the shared NKD modal: same live instance, moved there by the node entry
// (verified: re-parenting the mount container keeps the WebGL context, the loaded model and
// the camera — no second renderer, no reload). Only the LAYOUT changes.
const popped = ref(false)
const viewWrap = ref<HTMLDivElement | null>(null)
// Letterbox size in the popped layout. The export aspect stays the contract — filling a
// viewport-shaped box would frame something other than what the node actually outputs.
const fitW = ref(0)
const fitH = ref(0)
// The stage margins around the export frame, popped out: room for the edge rulers (with their
// numbers) and the floating columns, so none of them ever sits on the picture. ONE constant
// feeds both the wrapper's padding and resize()'s fit — they cannot disagree.
const FRAME_MARGIN = { x: 132, top: 34, bottom: 78 }
const stagePad = { padding: `${FRAME_MARGIN.top}px ${FRAME_MARGIN.x}px ${FRAME_MARGIN.bottom}px` }
// Edge rulers. Lens and Roll count in their own units, a tick per mm / per degree; Dolly is a
// distance, with no natural step, so it counts in doublings.
const LENS_RULER: RulerScale = { unitPx: 8, minor: 1, major: 10, decimals: 0, min: 2, max: 2000 }
const ROLL_RULER: RulerScale = { unitPx: 8, minor: 1, major: 10, decimals: 0, min: -180, max: 180 }
const DOLLY_RULER: RulerScale = { unitPx: 60, log: true, min: 0.01, max: 10000 }
const helpOpen = ref(false)
// [section, [what, keys, note?][]] — only what the viewer really does.
const SHORTCUTS: [string, [string, string[], string?][]][] = [
  ['View', [
    ['Orbit', [], 'drag'],
    ['Pan', [], 'right-drag'],
    ['Dolly', [], 'wheel or middle-drag'],
    ['Slow, precise move', ['Shift'], 'while dragging'],
    ['Axis view (orthographic)', [], 'click an axis of the corner gizmo'],
    ['Save / overwrite a camera', ['Shift'], 'click a slot 1–4'],
    ['Go back to a camera', [], 'click its slot'],
  ]],
  ['Object', [
    ['World / local axes', ['Q']],
    ['Move', ['W']],
    ['Rotate', ['E'], 'outside paint mode'],
    ['Scale', ['R']],
    ['Hide the gizmo', [], 'press its key again'],
    ['Move or turn the origin only', ['Alt'], 'drag the gizmo'],
    ['Fine gizmo drag', ['Shift'], 'drag the gizmo'],
  ]],
  ['Tools', [
    ['Paint mode', ['P']],
    ['Brush / eraser', [], 'B / E'],
    ['Temporary eraser', ['Alt'], 'left-drag'],
    ['Brush diameter', [], '[ ] or Alt + right-drag'],
    ['Undo / redo paint', [], 'Ctrl+Z / Ctrl+Shift+Z'],
    ['Place a pin', [], 'click the model'],
    ['Delete a pin', [], 'right-click it'],
    ['Fine pin drag', ['Shift'], 'drag a pin'],
    ['Orbit while painting or pinning', [], 'right-drag'],
    ['Resize the crop box', [], 'drag a face dot'],
  ]],
  ['Rulers and fields', [
    ['Change a ruler', [], 'drag its scale'],
    ['Fine steps (×0.1)', ['Shift'], 'drag'],
    ['Reset', [], 'double-click'],
    ['Step a focused ruler', ['←', '→']],
    ['Type an exact value', [], 'click a number field'],
    ['Shortcuts', ['?']],
    ['Close', ['Esc']],
  ]],
]
const showGrid = ref(true)
// On: the floor (shadow catcher, contact shadow, grid) hides what goes through it, which reads
// right for an object standing on it. Off: the whole object shows over the floor.
const floorClip = ref(true)
const status = ref('')
// Camera lock. A solved camera (fSpy) is a match to the plate — one stray orbit
// throws the match away and there is no undo, so an injected camera locks by
// default. Without one there is nothing to protect, so the camera stays free.
const camLocked = ref(false)
const hasCamera = ref(false)      // camera_info is wired and arriving
// Once the user has had an opinion, stop re-locking on every graph run —
// otherwise unlocking would only last until the next execute.
let lockChosenByUser = false
let gizmoDragging = false
let orbiting = false // a camera drag is live: Shift damps its pointer, same as the gizmo's
let detachFine: (() => void) | null = null
let detachGizmoFine: (() => void) | null = null

// Look-dev state. It lives here rather than in node widgets on purpose: the render — and
// the capture taken from it — happens in this browser, so a light change needs no round
// trip to the backend. Serialised with the node.
const env = ref(1.0) // strength of the backdrop lighting the model
const lightAz = ref(45)
const lightEl = ref(35)
const lightInt = ref(2.0)
const shadows = ref(true)
const shadowSoft = ref(3)
const shadowStr = ref(0.5)
// Contact shadow: a soft grounding blob rendered from below (three's RTT technique),
// independent of the key light — anchors the object to the floor regardless of key dir.
const contact = ref(false)
const contactStr = ref(0.8)
const contactBlur = ref(1.5)
// Height above the floor that casts, in SCENE UNITS. A contact is a physical distance — the
// few centimetres where a sole, a blade tip or a cape hem is actually near the ground. It used
// to be a fraction of the model's bounding box, which made it depend on the tallest thing in
// the model: raising a sword thickened the slab and smeared its whole silhouette on the floor.
const contactSlab = ref(0.05)
// Occlusion is a MATTE (depth-key), not physical: the injected map is thresholded and the
// chosen grey band hides the object — no 3D calibration. occFrom/occTo pick the band, invert
// flips the map. Only meaningful with a scene_depth connected. Serialised with the widget.
const occlude = ref(false)
const depthInvertUI = ref(false)
const occFrom = ref(0.5)
const occTo = ref(1.0)
// Object slice: a band of the OBJECT's own depth (1 nearest, 0 farthest). The cut is real: the
// viewer and the `image` composite show the object cut, and depth_slice is its silhouette.
const sliceNear = ref(1.0)
const sliceFar = ref(0.0)

// Depth range. The values themselves belong to the node's scene_depth_near/far widgets, but
// tuning them THERE costs a graph run per nudge — so the Depth tab drives them here (live
// preview + ground gizmo) and folds each change back into the widgets, the same channel
// Auto Z always used. Mirrors of the uniforms, which Vue cannot observe.
const dNearUI = ref(1)
const dFarUI = ref(30)
// Paint the depth pass in the viewport while the panel is open. OFF to start:
// opening the Depth tab used to replace the viewport with the depth map on the
// spot, and with no object loaded that is a black screen with no clue as to why
// — the tab reads as broken. Off, the panel opens on the scene you were already
// looking at with the near/far planes drawn on the ground, which is what you
// need to set the range in the first place; tick Preview to check the map. The
// value is saved with the widget, so anyone who likes it on keeps it on.
const depthView = ref(false)
const showRange = ref(true)    // draw where the near/far planes cut the ground
// Auto Z as a MODE, not a one-shot: the fit depends on where the camera is (the object's
// distance with no map; the floor rays with one), so orbiting invalidates it the moment it
// is applied. On = re-fit on every render. Off = the last fit stays put, which is what the
// old one-shot button did, so the toggle covers both.
const autoZ = ref(false)
const autoErr = ref('')        // why the last fit was skipped, shown in the panel
const rangeHint = ref('')      // why the ground lines are not being drawn
// While Auto is on, Near/Far edit these instead: the fit is the base and these pad it.
const nearOff = ref(0)
const farOff = ref(0)
// With no scene map the depth export historically auto-fitted to the model's own bounds:
// stable-looking, but the range moves with every orbit and cannot be dialled. Manual swaps
// that for the same dNear/dFar the scene-map path uses. Off = the old behaviour, untouched.
const depthManual = ref(false)
const objZ = ref('')           // the object's view-z span — what near/far have to bracket

// Fill lights on TOP of the directional key: soft area (RectAreaLight, LTC) lights the user
// grows. Point/spot were dropped — three can't blur a point's shadow and the area gives the
// soft fill + shadow the whole feature is for. Each aims at a target (default: the origin).
type LightCfg = {
  id: number
  x: number; y: number; z: number
  tx: number; ty: number; tz: number // aim target
  color: string
  intensity: number
  size: number  // area edge (scene units) — also the shadow softness
  shadow: boolean
}
const lights = reactive<LightCfg[]>([])
const selectedLightId = ref<number | null>(null)
let lightSeq = 1

// Object transform, applied on TOP of whatever Model Info handed over (that stays on the
// model itself; this lives on a wrapper group). Rotation/scale happen around a chosen
// pivot — 'bottom' keeps a grounded object on the ground while it scales.
const objPos = reactive({ x: 0, y: 0, z: 0 })
const objRot = reactive({ x: 0, y: 0, z: 0 }) // degrees
const objScale = ref(1)
const pivotMode = ref<'bottom' | 'center' | 'origin' | 'custom'>('bottom')
// 'custom' pivot: a point the user placed by hand, in group-local space. MoGe/DA3 meshes often
// arrive with their bbox nowhere near what you want to spin, and the three presets can't help.
const pivotCustom = new THREE.Vector3()
const pivotEdit = ref(false) // Alt held: the gizmo moves the PIVOT, leaving the object put
// The origin's own orientation (Alt + rotate gizmo): the holder's rotation, so the group's axes
// (= the gizmo's Local axes and the panel's Rot) can turn while the object stays put.
// Object orientation in the world = group q · originQ.
const originQ = new THREE.Quaternion()
const gizmoMode = ref<'off' | 'translate' | 'rotate' | 'scale'>('off')
// Which axes the gizmo hands you: the world's, or the object's own. three's own default is
// 'world'. NOTE it has no say over Scale — TransformControls hard-codes `space = 'local'` for
// scale mode ("scale always oriented to local rotation"), so this only moves Move and Rotate.
const gizmoSpace = ref<'world' | 'local'>('world')
// Mirror guide: the model's symmetry plane, drawn as a dotted rectangle where the plane
// cuts the model's box. A guide for the bake node's `mirror` option (which is where the
// choice actually lives): it lets you see whether the model IS symmetric about that axis
// before painting one side and trusting the other. Pure viewport state, nothing exported.
type MirrorAxis = 'none' | 'X' | 'Y' | 'Z'
const mirrorGuide = ref<MirrorAxis>('none')
let mirrorLine: THREE.LineLoop | null = null

// ── Crop volume ───────────────────────────────────────────────────────────
// A box that keeps what is inside it and hides the rest. Monocular scene models (MoGe,
// SHARP) project their background out towards infinity, so the raw bbox is enormous while
// the usable content sits in a speck at the middle — Frame model then parks the camera a
// kilometre away. Cropping is what gives the framing something sane to measure.
//
// The box IS an Object3D, child of `model` (so it follows the Load3D placement and the Object
// transform for free, same as the mirror guide): its position is the centre, its quaternion the
// orientation and its SCALE the half-extents of a ±1 unit box. Holding it as a transform rather
// than as min/max is what makes a rotated crop cost nothing — the clip planes and Spark's box
// sdf both read the orientation straight off this one matrix.
const cropOn = ref(false)
let cropFitted = false // a box the user has never sized would crop to a meaningless ±1
let cropBoxObj: THREE.Object3D | null = null
let cropWire: THREE.LineSegments | null = null
let cropHandles: THREE.Mesh[] = [] // 6 face grips, in the scene so the box's scale can't squash them
let cropEdit: any = null // Spark SplatEdit — the splat path
let cropSdf: any = null
let sparkMod: any = null // the dynamically imported module, kept for SplatEdit
// Six world-space half-spaces — the mesh path. Mutated in place: three only recompiles a
// shader when the plane COUNT changes, so moving them every frame is free.
const cropPlanes = [0, 0, 0, 0, 0, 0].map(() => new THREE.Plane())
// The floor's own half-space, in world units, where the shadow catcher sits.
const floorPlane = new THREE.Plane(
  new THREE.Vector3(...FLOOR_HALF_SPACE.normal), FLOOR_HALF_SPACE.constant)
let clipCount = 0 // how many planes the materials carry, so needsUpdate fires only on a change
// Object slice: two planes square to the camera, on the model only. renderFrame decides per pass:
// on with the backdrop (viewer, `image`) and for the depth_slice pass; off for object/mask.
let sliceOn = false
const slicePlanes = [new THREE.Plane(), new THREE.Plane()]
const modelPlanes: THREE.Plane[] = []
let modelClipCount = 0
let sliceRangeKey = ''
let sliceRange: [number, number] = [0, 1]
// The cut keeps only the VISIBLE surface inside the band: where the front is cut away, the back of
// the object must not show through. A depth pre-pass of the whole object (pushed back a hair so
// its own surface still passes LessEqual), then the cut object marks the stencil where it wins.
// The depth is cleared after, so the floor and its shadows behind the cut part still draw, and
// the normal render draws the model only on marked pixels.
const slicePreMat = new THREE.MeshBasicMaterial({
  colorWrite: false, side: THREE.DoubleSide,
  polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
})
const sliceMarkMat = new THREE.MeshBasicMaterial({
  colorWrite: false, depthWrite: false, side: THREE.DoubleSide,
  stencilWrite: true, stencilRef: 1, stencilFunc: THREE.AlwaysStencilFunc,
  stencilZPass: THREE.ReplaceStencilOp,
})
let slicePreCount = 0
let sliceMarkCount = 0
// Face drag in flight. The plane, the axis and the START size are all pinned at pointerdown:
// deriving the face from where it began is what lets Shift be toggled mid-drag without a jump.
let cropDrag: {
  axis: 0 | 1 | 2; sign: 1 | -1
  plane: THREE.Plane; axisL: THREE.Vector3; origin: THREE.Vector3
  startHalf: number; startCentre: THREE.Vector3
  lastT: number; acc: number
} | null = null
let cropDragging = false
// Mirrors setHelpersVisible so updateCrop can honour it without asking helpersVisible(), which
// would read the very object updateCrop is about to write.
let cropHelpersOn = true

// ── Camera pins ───────────────────────────────────────────────────────────
// Pin a point of the model, drag it to where it belongs in the image, and the CAMERA moves to
// make it so: the object stays where it is, which is how you find a scene's perspective by
// fitting a known object to it. Targets are NDC, so they mean the same at any viewport size.
type CamPin = { p: [number, number, number]; t: [number, number] } // model-space point, image target
const pinMode = ref(false)
const pins = ref<CamPin[]>([])
const pinLens = ref(true)
const pinCanvas = ref<HTMLCanvasElement | null>(null)
let pinDrag: { pin: CamPin; x: number; y: number } | null = null
const PIN_GRAB = 14 // viewport pixels
const PIN_MIN_FOR_LENS = 4 // below this the lens is underdetermined and would just wander
// Ghost view while pinning: the object see-through with its contours in yellow, so the photo's
// own object shows through and edges can be laid on edges. View only: capture() never sees it.
const ghostView = ref(true)
const ghostOpacity = ref(0.35)
const ghostDetail = ref(0.5)
const ghostBack = ref(true) // hidden contours, dashed (meshes only)

// ── 3D mask brush ─────────────────────────────────────────────────────────
// Paint, on the model itself, the region an inpaint may touch. The mask lives on the
// VERTICES (a float attribute `nkdMask`), which works the same for a UV-mapped mesh and
// for a vertex-coloured one, has no seams, and on a generated mesh is dense enough to
// say "this part". It leaves the viewport two ways: rendered from the current camera as
// `paint_mask` (the 2D mask of THIS view, pixel-aligned with `image`), and packed whole
// as `mask3d` for the bake, which then paints only inside it whatever view the paint
// came from. It lives in memory, not in the workflow: 700k floats do not belong in JSON.
const maskPaint = ref(false)
const brushSize = ref(80) // diameter in viewport pixels
const brushRadius = computed(() => brushSize.value / 2)
const erasing = ref(false)
let sizing: { x: number; size: number } | null = null
const undoMask: Uint8Array[] = []
const redoMask: Uint8Array[] = []
const maskHasPaint = ref(false)
let maskOverlay: THREE.Group | null = null
let maskPairs: { src: THREE.Mesh; tint: THREE.Mesh }[] = []
type ProjMesh = { attr: THREE.BufferAttribute; sx: Float32Array; sy: Float32Array; z: Float32Array; ok: Uint8Array }
// Every vertex projected to the viewport, reused by the hover ring and by the stroke.
// Rebuilt only when the camera or the model moved (their matrices are the key), because
// at 700k vertices it costs tens of milliseconds and a pointermove cannot pay that.
let proj: { key: string; meshes: ProjMesh[]; tanHalf: number; width: number; height: number } | null = null
let stroke: { erase: boolean; before: Uint8Array; changed: boolean } | null = null
// The brush, shown where it would paint: a dotted ring the size of the sphere, on the
// surface under the cursor, facing the camera. Without it you are guessing the radius.
let brushRing: THREE.LineLoop | null = null
// A mask restored from the workflow, waiting for its model to load.
let pendingMask3d: MaskBlob | null = null
const MASK_VERT = `attribute float nkdMask; varying float vM;
void main(){ vM = nkdMask; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`
// In paint mode the whole model goes under a dark veil and the mask reads bright purple
// on top of it: judging a mask against a busy texture is guesswork. Out of paint mode the
// veil lifts and the painted region stays, quieter, so you still see what you did.
const maskTintMat = new THREE.ShaderMaterial({
  vertexShader: MASK_VERT,
  fragmentShader: `varying float vM; uniform float uPaint;
void main(){
  float veil = uPaint * 0.7 * (1.0 - vM);
  float mask = vM * mix(0.4, 0.9, uPaint);
  float a = max(veil, mask);
  if (a < 0.01) discard;
  vec3 purple = vec3(0.78, 0.32, 1.0);
  gl_FragColor = vec4(mix(vec3(0.0), purple, vM), a);
}`,
  uniforms: { uPaint: { value: 0.0 } },
  transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
})
const maskExportMat = new THREE.ShaderMaterial({
  vertexShader: MASK_VERT,
  fragmentShader: `varying float vM; void main(){ gl_FragColor = vec4(vec3(vM), 1.0); }`,
})
// Splat→mesh converters (Tripo & co.) often ship the texture baked into an UNLIT material or the
// emissive channel, so the object self-lights and ignores shadows. Unbake rebuilds a lit
// MeshStandard using that texture as albedo, so lights and shadows land on it.
const unbake = ref(false)
// Splat meshes are a faceted triangle soup → harsh per-face shading. Smooth averages face normals
// per spatial-grid cell (fast, O(n)); 0 = original, higher = coarser cells = softer shading.
const smooth = ref(0)
// glTF mandates FLAT normals when a mesh ships no NORMAL attribute, and GLTFLoader obeys by
// setting flatShading (three 0.180, GLTFLoader.js:3581) — which is exactly how a Hunyuan3D mesh
// (POSITION + TEXCOORD_0, no normals) arrives: hard facets. Auto-smooth averages them per shared
// vertex, the same thing a DCC's auto-smooth does. Meshes WITH authored normals are left alone.
const autoSmooth = ref(true)

const renderer = shallowRef<THREE.WebGLRenderer | null>(null)
const scene = new THREE.Scene()
const DEFAULT_FOV = 35
const camera = new THREE.PerspectiveCamera(DEFAULT_FOV, 1, 0.01, 10000)
// Full-frame 36mm back, so the millimetre readout is the same number the fSpy node
// solves: its focalMm = 36 / (2·tan(fovH/2)) is algebraically identical to three's
// vertical form once the aspect is folded in. three's own default gauge is 35, which
// would read ~3% short of every other lens figure in the pack.
camera.filmGauge = 36
// Mirror of the camera's focal length in 35mm-equivalent mm, which Vue cannot observe.
// The camera stays the single source of truth (camera.fov is what cameraInfo() reports
// and what the export renders through); this ref only exists so the field can show it.
// Millimetres, not degrees, because that is what a lens is labelled with — you match a
// plate by knowing it was shot on a 24mm, and nobody reads a spec sheet in degrees.
const focal = ref(camera.getFocalLength())
// The ↺ target: DEFAULT_FOV expressed in mm at the CURRENT format. Reads props.aspect
// directly so it re-runs when the export size changes — a fixed angle is a different
// focal length on a different film back.
const defaultFocal = computed(() =>
  0.5 * (36 / Math.max(props.aspect.w / props.aspect.h, 1)) / Math.tan(THREE.MathUtils.degToRad(DEFAULT_FOV / 2)))
// Dutch angle, in degrees. Unlike fov this one has no home on the camera: OrbitControls
// re-runs lookAt(target) every frame, which rebuilds the orientation from camera.up — so
// a roll written into camera.rotation.z would be wiped before it was ever drawn. Rolling
// UP is the version lookAt cannot undo, and it survives orbiting for free.
const roll = ref(0)
let controls: OrbitControls | null = null
let viewHelper: ViewHelper | null = null // axis gizmo, bottom-right: click an axis for that view
// An axis view is for judging alignment, and perspective is exactly what ruins that: parallel
// edges converge and a straight-on face still shows its sides. So those views render through an
// orthographic twin of the camera. It is a TWIN, not a replacement — the perspective camera
// stays the one piece of state (the lens, the roll, camera_info, what fSpy solves against), and
// the twin only mirrors it, so nothing has to be converted back on the way out.
const orthoCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.01, 10000)
const orthoView = ref(false)
const orthoAim = new THREE.Quaternion() // the orientation the axis view was entered at
let wasFlying = false // the ViewHelper was animating on the PREVIOUS frame — see loop()
// Saved viewpoints. cameraInfo() already carries pose + lens + orbit target, so a slot is just
// that plus the roll, which lives outside it (it is baked into camera.up, not the quaternion).
const CAM_SLOTS = 4
const camSlots = ref<({ cam: any; roll: number } | null)[]>(Array(CAM_SLOTS).fill(null))
const viewClock = new THREE.Clock()
let transformControls: TransformControls | null = null
let gizmoHelper: THREE.Object3D | null = null // what actually gets added to the scene in r0.18x
const gizmoLightId = ref<number | null>(null) // when the gizmo is dragging a light body
const gizmoTargetId = ref<number | null>(null) // when the gizmo is dragging a light's aim target
let extraLightsGroup: THREE.Group | null = null
const lightObjs = new Map<number, { light: THREE.Light; caster?: THREE.SpotLight; helper?: THREE.Object3D; target?: THREE.Object3D }>()
let rectLibReady = false

// Background lives in its own scene, drawn before the model with depth off.
const bgScene = new THREE.Scene()
const bgCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, -1, 1)
let bgMesh: THREE.Mesh | null = null
let bgTexture: THREE.Texture | null = null

// The backdrop's depth, written into the depth buffer so the photo can occlude the model.
// A separate colourless pass rather than folding it into the background material: that keeps
// three's colour-space handling of the photo untouched.
const bgDepthScene = new THREE.Scene()
let bgDepthMesh: THREE.Mesh | null = null
let sceneDepthTexture: THREE.Texture | null = null
// The map's greys, read once per map. The floor fit used to re-draw and re-read the image
// on every call; with Auto re-fitting each frame that would be a 256×256 drawImage +
// getImageData per frame, for pixels that cannot change until the map itself does.
let depthPixels: { data: Uint8ClampedArray; w: number; h: number } | null = null
// Monocular maps are disparity unless the node says otherwise. A ref, not a plain let, so the
// Depth panel can show it — renderDepthPass reads it into the uniform on every pass anyway.
const sceneDepthInverseSpace = ref(true)
const hasSceneDepth = ref(false) // mirrors sceneDepthTexture for the template (plain let, not reactive)

/** Is this panel ON SCREEN — one definition, used by the template AND by everything that has to
 *  react to a panel appearing. They used to be separate: the template asked `popped || tab`, the
 *  render loop and the light-joystick redraw asked `tab` alone. Identical while tabs were the only
 *  way to show a panel, and silently wrong the moment the sidebar showed all four at once (the
 *  depth preview never painted, and the light sphere stayed blank until you dragged it). */
const objectPanelOpen = computed(() => popped.value)
const lightPanelOpen = computed(() => popped.value)
const depthPanelOpen = computed(() => popped.value)
const occludePanelOpen = computed(() => popped.value)

const DEPTH_FRAG = `
uniform sampler2D depthMap;
uniform float invert;
uniform float occFrom;
uniform float occTo;
in vec2 vUvD;
out vec4 fragColor;
void main() {
  float d = texture(depthMap, vUvD).r;
  if (invert > 0.5) d = 1.0 - d;
  float dc = clamp(d, 0.0, 1.0);
  // MATTE occlusion (depth-key), NOT physical: the injected map is used directly as a
  // foreground mask. Where the (post-invert) grey lands inside the chosen [occFrom, occTo]
  // band, the scene counts as FOREGROUND and hides the object — depth 0 (nearest) rejects
  // it whatever its own 3D depth. Outside the band, depth 1 (farthest) lets it through.
  float occ = step(occFrom, dc) * step(dc, occTo);
  gl_FragDepth = occ > 0.5 ? 0.0 : 1.0;
  // The depth EXPORT's base layer is the scene map VERBATIM (post-invert, near = white).
  fragColor = vec4(vec3(dc), 1.0);
}
`

const bgDepthMaterial = new THREE.ShaderMaterial({
  glslVersion: THREE.GLSL3,
  uniforms: {
    depthMap: { value: null },
    invert: { value: 0 },
    occFrom: { value: 0.5 }, // occlude where the (post-invert) grey is in [occFrom, occTo]
    occTo: { value: 1.0 },   // near = white = 1, so [0.5,1] hides behind the nearer half
    // dNear/dFar drive the depth EXPORT's object tone (linearDepthMaterial), not occlusion.
    dNear: { value: 1 },
    dFar: { value: 30 },
  },
  vertexShader: `
    out vec2 vUvD;
    void main() {
      vUvD = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: DEPTH_FRAG,
  // Colour on: the quad only ever draws inside the depth EXPORT, where its greyscale IS
  // the scene layer of the composited depth map. It never occludes the colour renders.
  colorWrite: true,
  depthWrite: true,
  // Depth writes only happen while DEPTH_TEST is enabled — turning the test off (the obvious
  // choice for a pass that should never be rejected) silently discards every write. Keep the
  // test on and let it always pass instead. Measured: with depthTest:false, nothing occludes.
  depthTest: true,
  depthFunc: THREE.AlwaysDepth,
})

// Object depth for the composited export: view-z remapped into the scene map's own
// grey-vs-distance curve, so the object's tone matches the scene's at the same distance.
// Monocular maps are INVERSE depth (disparity): grey ~ 1/z, falling off fast near the
// camera — a linear remap there paints a mid-room object near-white (measured). `inv`
// picks the curve; dNear/dFar anchor it, same values that place the map in scene units.
// `clipping: true` plus the four chunks are what make the crop volume reach the depth EXPORT.
// A ShaderMaterial gets none of three's clipping for free — without this the colour frame
// would be cropped and the depth PNG beside it would not, which is the worst kind of wrong:
// silently inconsistent. The chunks use `varying`, which three #defines to in/out for GLSL3.
// `mvPosition` is not a free choice of name: clipping_planes_vertex reads that exact symbol.
const linearDepthMaterial = new THREE.ShaderMaterial({
  glslVersion: THREE.GLSL3,
  clipping: true,
  uniforms: { dNear: { value: 1 }, dFar: { value: 30 }, inv: { value: 1 } },
  vertexShader: `
    #include <clipping_planes_pars_vertex>
    out float vZ;
    void main() {
      vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
      vZ = -mvPosition.z;
      gl_Position = projectionMatrix * mvPosition;
      #include <clipping_planes_vertex>
    }
  `,
  fragmentShader: `
    #include <clipping_planes_pars_fragment>
    uniform float dNear;
    uniform float dFar;
    uniform float inv;
    in float vZ;
    out vec4 fragColor;
    void main() {
      #include <clipping_planes_fragment>
      float z = max(vZ, 1e-4);
      float g = inv > 0.5
        ? (1.0 / z - 1.0 / dFar) / (1.0 / dNear - 1.0 / dFar)
        : (dFar - z) / (dFar - dNear);
      fragColor = vec4(vec3(clamp(g, 0.0, 1.0)), 1.0);
    }
  `,
})

// Window-depth fallback for the no-scene-map, no-manual-range case. A singleton: the depth
// pass now runs every frame in preview, and a per-frame new/dispose is pure churn.
const meshDepthMaterial = new THREE.MeshDepthMaterial()

// ── Depth range gizmo ─ a camera-facing plane projects to the SAME rectangle at any
// distance, so drawing the near/far planes themselves would stack two identical rectangles
// on screen and show nothing. Their intersection with the ground (y=0, where fSpy puts the
// origin) is a line that does move with distance — that is what reads from the camera.
let rangeGizmo: THREE.Group | null = null
let nearLine: THREE.Line | null = null
let farLine: THREE.Line | null = null

let grid: THREE.GridHelper | null = null
let pivotGroup: THREE.Group | null = null // wraps the model; carries the user transform
let pivotP = new THREE.Vector3() // pivot point in MODEL space, cached
let modelHolder: THREE.Group | null = null // inside pivotGroup at -pivotP, so the group sits ON the pivot
let keyLight: THREE.DirectionalLight | null = null
let shadowCatcher: THREE.Mesh | null = null

// ── Contact shadow (RTT) ─ three's webgl_shadow_contact technique: an ortho camera under
// the object renders its depth into a target, two blur passes soften it, and a ground plane
// shows the result. Recomputed only when the object moves (contactDirty) — light-independent.
let contactGroup: THREE.Group | null = null
let contactRT: THREE.WebGLRenderTarget | null = null
let contactRTBlur: THREE.WebGLRenderTarget | null = null
let contactPlane: THREE.Mesh | null = null
let contactBlurPlane: THREE.Mesh | null = null
let contactCam: THREE.OrthographicCamera | null = null
let contactDepthMat: THREE.MeshDepthMaterial | null = null
let contactHBlur: THREE.ShaderMaterial | null = null
let contactVBlur: THREE.ShaderMaterial | null = null
let contactDirty = true
const CONTACT_RES = 512

// Separable 9-tap gaussian, ported from three's Horizontal/VerticalBlurShader.
const BLUR_VERT = `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }`
const blurFrag = (axis: 'x' | 'y') => `
  uniform sampler2D tDiffuse; uniform float amount; varying vec2 vUv;
  void main() {
    vec4 sum = vec4(0.0);
    vec2 d = ${axis === 'x' ? 'vec2(amount, 0.0)' : 'vec2(0.0, amount)'};
    sum += texture2D(tDiffuse, vUv - 4.0*d) * 0.051;
    sum += texture2D(tDiffuse, vUv - 3.0*d) * 0.0918;
    sum += texture2D(tDiffuse, vUv - 2.0*d) * 0.12245;
    sum += texture2D(tDiffuse, vUv - 1.0*d) * 0.1531;
    sum += texture2D(tDiffuse, vUv) * 0.1633;
    sum += texture2D(tDiffuse, vUv + 1.0*d) * 0.1531;
    sum += texture2D(tDiffuse, vUv + 2.0*d) * 0.12245;
    sum += texture2D(tDiffuse, vUv + 3.0*d) * 0.0918;
    sum += texture2D(tDiffuse, vUv + 4.0*d) * 0.051;
    gl_FragColor = sum;
  }
`
let envRT: THREE.WebGLRenderTarget | null = null
let model: THREE.Object3D | null = null
let modelIsSplat = false
const modelIsSplatRef = ref(false) // the same, for the template
let bgKey = ''    // which file the backdrop and the scene depth were loaded from
let depthKey = ''
let splatBox: THREE.Box3 | null = null // Spark walks every gaussian to measure: once per model
let splatPoints: Float32Array | null = null // gaussian centres in model space, for picking pins
let sparkRenderer: THREE.Object3D | null = null // Spark's draw pass; nothing paints splats without it
let loadGeneration = 0
// Which file is actually in the scene. viewUrl() appends a random cache-buster so it
// can never be compared; the REF is what identifies the file. The backend now names
// temp models after their contents, so unchanged geometry keeps the same ref and this
// skips a download, a parse and a visible flash on every queue.
let loadedModelKey = ''
let raf = 0
let ro: ResizeObserver | null = null

// Backdrop colour when no bg_image is wired. It is a real quad, not the clear colour, so it
// lands in the exported composite — which is the point: a mesh with holes (MoGe, DA3) exports
// this behind them. The isolated `object` pass skips the backdrop entirely, so its alpha and
// the mask are untouched whatever this is set to. Default = the old hardcoded grey.
const bgColor = ref('#111318')
// Draw the wired plate, or just its colour? Off keeps the environment lighting the photo
// gives (that is the point — grab its colours as GI) while leaving the photo out of the
// viewport AND out of the export, since both go through the same quad.
const showBg = ref(true)
const hasBgImage = ref(false) // mirrors bgTexture for the template (bgTexture is a plain let)
// Was a plate wired the last time a payload landed? Only the RISING edge (none -> wired)
// re-shows the backdrop. Reacting to every run instead would make the hide button useless,
// and never reacting leaves a plate you just connected invisible with its toggle buried —
// the same flank rule the camera lock already uses.
let bgWired = false

function initScene() {
  scene.background = null
  grid = new THREE.GridHelper(10, 10, 0x4ab4ff, 0x2a2d36)
  ;(grid.material as THREE.Material).opacity = 0.35
  ;(grid.material as THREE.Material).transparent = true
  ;(grid.material as THREE.Material).depthWrite = false // its lines would nick a splat under the floor
  scene.add(grid)

  // Low ambient only: the backdrop's own colour does the filling, via scene.environment.
  scene.add(new THREE.AmbientLight(0xffffff, 0.15))

  pivotGroup = new THREE.Group()
  scene.add(pivotGroup)
  // The model hangs one level down, offset by -pivot. That is what lets pivotGroup's own origin
  // BE the pivot - which is where TransformControls draws itself and what it rotates about.
  modelHolder = new THREE.Group()
  pivotGroup.add(modelHolder)

  keyLight = new THREE.DirectionalLight(0xffffff, lightInt.value)
  keyLight.castShadow = true
  keyLight.shadow.mapSize.set(2048, 2048)
  keyLight.shadow.bias = -0.0015
  keyLight.shadow.blurSamples = 25 // VSM gaussian samples for the soft blur
  scene.add(keyLight)
  scene.add(keyLight.target)

  // Catches the key light's shadow and nothing else, so the model drops a shadow onto the
  // photo. fSpy puts the origin on the ground, which is why y=0 is the right plane.
  shadowCatcher = new THREE.Mesh(
    new THREE.PlaneGeometry(200, 200),
    new THREE.ShadowMaterial({ opacity: shadowStr.value })
  )
  shadowCatcher.rotation.x = -Math.PI / 2
  shadowCatcher.receiveShadow = true
  ;(shadowCatcher.material as THREE.Material).depthWrite = floorClip.value
  scene.add(shadowCatcher)

  applyLighting()
  initContactShadow()
  initExtraLights()
  initRangeGizmo()

  bgMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(2, 2),
    new THREE.MeshBasicMaterial({ color: bgColor.value, depthWrite: false, depthTest: false })
  )
  bgScene.add(bgMesh)

  // Same geometry and scale as the backdrop, so its depth lands on the same pixels.
  bgDepthMesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), bgDepthMaterial)
  bgDepthScene.add(bgDepthMesh)

  camera.position.set(2, 1.5, 3)
  camera.lookAt(0, 0, 0)
  updateEnvironment() // no plate yet → the white fill, so Env does something from the start
}

/** Cover-fit the backdrop quad. Bails on a non-finite aspect rather than writing NaN.
 *  The depth quad gets the same scale — any mismatch and the occlusion lands off-register. */
function fitBackground() {
  if (!renderer.value) return
  const image = bgTexture?.image ?? sceneDepthTexture?.image
  if (!image) return
  const size = renderer.value.getSize(new THREE.Vector2())
  const imageAspect = image.width / image.height
  const targetAspect = size.x / size.y
  if (!isFinite(imageAspect) || !isFinite(targetAspect) || targetAspect <= 0) return
  const sx = imageAspect > targetAspect ? imageAspect / targetAspect : 1
  const sy = imageAspect > targetAspect ? 1 : targetAspect / imageAspect
  bgMesh?.scale.set(sx, sy, 1)
  bgDepthMesh?.scale.set(sx, sy, 1)
}

/** Draws the backdrop, then its depth (if any), then the model — which is depth-tested
 *  against it, so the photo can occlude the model. `drawBackdrop` off keeps the depth
 *  occlusion while leaving the colour out, which is what the isolated-object capture wants. */
/** Push the look-dev state onto the scene. Called on every control change. */
function applyLighting() {
  scene.environmentIntensity = env.value
  if (keyLight) {
    // The joystick is CAMERA-relative on the horizontal axis: az 0 = from the viewer,
    // 90 = from screen-right. Add the camera's yaw so an injected (fSpy) or orbited
    // camera still reads the widget as a frontal perspective. Elevation stays global.
    const fwd = camera.getWorldDirection(new THREE.Vector3())
    const camYaw = Math.atan2(-fwd.x, -fwd.z)
    const az = THREE.MathUtils.degToRad(lightAz.value) + camYaw
    const el = THREE.MathUtils.degToRad(lightEl.value)
    // Far enough out that the shadow frustum covers the model whatever its scale.
    const d = 30
    keyLight.position.set(
      d * Math.cos(el) * Math.sin(az),
      d * Math.sin(el),
      d * Math.cos(el) * Math.cos(az)
    )
    keyLight.target.position.set(0, 0, 0)
    keyLight.intensity = lightInt.value
    // A splat casts nothing, and an unused map keeps its ~64 MB until it is let go.
    keyLight.castShadow = shadows.value && !modelIsSplat
    if (!keyLight.castShadow && keyLight.shadow.map) {
      const s: any = keyLight.shadow
      s.map.dispose(); s.map = null
      s.mapPass?.dispose(); s.mapPass = null
    }
    keyLight.shadow.radius = shadowSoft.value // spreads the PCF kernel; needs PCFShadowMap
    const cam = keyLight.shadow.camera as THREE.OrthographicCamera
    cam.left = -12; cam.right = 12; cam.top = 12; cam.bottom = -12
    cam.near = 0.5; cam.far = 80
    cam.updateProjectionMatrix()
  }
  if (shadowCatcher) {
    ;(shadowCatcher.material as THREE.ShadowMaterial).opacity = shadowStr.value
    shadowCatcher.visible = shadows.value
  }
  drawSphere()
}

// ── Key-light sphere joystick (same control as Relight's directional widget) ──
const sphereCv = ref<HTMLCanvasElement | null>(null)
const SPHERE_R = 42

function drawSphere() {
  const cv = sphereCv.value
  if (!cv) return // panel closed; redrawn when it opens
  const ctx = cv.getContext('2d')
  if (!ctx) return
  const cx = cv.width / 2
  const cy = cv.height / 2
  const r = SPHERE_R
  ctx.clearRect(0, 0, cv.width, cv.height)

  ctx.save()
  ctx.beginPath()
  ctx.arc(cx, cy, r, 0, Math.PI * 2)
  ctx.clip()
  const grad = ctx.createRadialGradient(cx - r * 0.3, cy - r * 0.35, r * 0.05, cx, cy, r)
  grad.addColorStop(0, 'rgba(65,65,92,0.94)')
  grad.addColorStop(1, 'rgba(10,10,20,0.94)')
  ctx.fillStyle = grad
  ctx.fillRect(cx - r, cy - r, r * 2, r * 2)
  ctx.strokeStyle = 'rgba(110,110,150,0.28)'
  ctx.lineWidth = 1
  for (const latDeg of [0, 30, -30, 60, -60]) {
    const latRad = (latDeg * Math.PI) / 180
    const ry = Math.cos(latRad) * r
    ctx.beginPath()
    ctx.ellipse(cx, cy - Math.sin(latRad) * r, ry, ry * 0.22, 0, 0, Math.PI * 2)
    ctx.stroke()
  }
  ctx.beginPath()
  ctx.ellipse(cx, cy, r * 0.22, r, 0, 0, Math.PI * 2)
  ctx.stroke()
  ctx.beginPath()
  ctx.arc(cx - r * 0.32, cy - r * 0.38, r * 0.16, 0, Math.PI * 2)
  ctx.fillStyle = 'rgba(255,255,255,0.09)'
  ctx.fill()
  ctx.restore()

  ctx.beginPath()
  ctx.arc(cx, cy, r, 0, Math.PI * 2)
  ctx.strokeStyle = 'rgba(140,140,180,0.6)'
  ctx.lineWidth = 1.5
  ctx.stroke()

  // Same frame as the key light: +elevation is up, azimuth 0 points at the viewer.
  const az = THREE.MathUtils.degToRad(lightAz.value)
  const el = THREE.MathUtils.degToRad(lightEl.value)
  const dotX = cx + (r - 4) * Math.cos(el) * Math.sin(az)
  const dotY = cy - (r - 4) * Math.sin(el)
  const behind = Math.cos(el) * Math.cos(az) < 0

  ctx.beginPath()
  ctx.moveTo(cx, cy)
  ctx.lineTo(dotX, dotY)
  ctx.strokeStyle = behind ? 'rgba(74,180,255,0.27)' : 'rgba(74,180,255,0.73)'
  ctx.lineWidth = 1.5
  ctx.stroke()

  const ch = r * 0.08
  ctx.strokeStyle = 'rgba(180,180,200,0.4)'
  ctx.lineWidth = 1
  ctx.beginPath(); ctx.moveTo(cx - ch, cy); ctx.lineTo(cx + ch, cy); ctx.stroke()
  ctx.beginPath(); ctx.moveTo(cx, cy - ch); ctx.lineTo(cx, cy + ch); ctx.stroke()

  ctx.beginPath()
  ctx.arc(dotX, dotY, 5, 0, Math.PI * 2)
  ctx.fillStyle = behind ? 'rgba(74,180,255,0.33)' : '#4ab4ff'
  ctx.fill()
  ctx.strokeStyle = behind ? 'rgba(255,255,255,0.25)' : 'rgba(255,255,255,0.9)'
  ctx.lineWidth = 1
  ctx.stroke()
}

function onSphereDown(e: PointerEvent) {
  const cv = sphereCv.value
  if (!cv) return
  e.preventDefault()
  cv.setPointerCapture(e.pointerId)
  let prevX = e.clientX
  let prevY = e.clientY
  const sens = 90 / SPHERE_R // degrees per pixel, same feel as Relight's widget
  const onMove = (ev: PointerEvent) => {
    lightAz.value = Math.round((((lightAz.value + (ev.clientX - prevX) * sens) % 360) + 540) % 360 - 180)
    lightEl.value = Math.round(Math.max(-90, Math.min(90, lightEl.value - (ev.clientY - prevY) * sens)))
    prevX = ev.clientX
    prevY = ev.clientY
    applyLighting()
  }
  const onUp = () => {
    cv.removeEventListener('pointermove', onMove)
    cv.removeEventListener('pointerup', onUp)
  }
  cv.addEventListener('pointermove', onMove)
  cv.addEventListener('pointerup', onUp)
}

// The panel is v-if'd, so the canvas only exists while it is open.
// The canvas only exists once the panel is in the DOM, so the redraw has to follow the panel
// being SHOWN — not the tab being clicked, which never happens in the sidebar.
watch(lightPanelOpen, (on) => { if (on) void nextTick(drawSphere) }, { immediate: true })

/** Flat white 2:1 equirect for the no-plate case. NOT 1×1: PMREM sizes its cube off
 *  image.width/4, and a source that small gives a negative max mip — three then emits
 *  `#define CUBEUV_TEXEL_HEIGHT 1` (an int) and the standard-material shader fails to
 *  compile, which renders the whole scene black. 64×32 is 8 kB and mips cleanly. */
function whiteEquirect() {
  return new THREE.DataTexture(new Uint8Array(64 * 32 * 4).fill(255), 64, 32)
}

/** The plate, small, as a 2:1 equirect. PMREM sizes its targets off the source width, and the
 *  environment is a colour cast: a 4K plate would hold ~190 MiB for what 1024 px says as well.
 *  Drawn to a canvas, which also keeps it apart from the backdrop quad's own texture. */
const ENV_WIDTH = 1024
function plateEquirect(image: HTMLImageElement) {
  const cv = document.createElement('canvas')
  cv.width = Math.min(ENV_WIDTH, image.width)
  cv.height = Math.max(1, Math.round(cv.width / 2))
  const ctx = cv.getContext('2d')!
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(image, 0, 0, cv.width, cv.height)
  const t = new THREE.CanvasTexture(cv)
  t.colorSpace = THREE.SRGBColorSpace
  return t
}

/** The backdrop as an environment, so the model picks up the scene's colour.
 *  A flat photo is not a 360 capture — this is a colour cast, not true reflections.
 *  With nothing wired it is a flat white equirect, so Env reads as a plain global fill
 *  on the geometry instead of doing nothing at all. Same PMREM path either way — one
 *  code path, one slider. Follows the WIRE, not `showBg`: hiding the plate while keeping
 *  its colours as light is exactly what the toggle is for. */
function updateEnvironment() {
  const r = renderer.value
  if (!r) return
  envRT?.dispose()
  envRT = null
  const pmrem = new THREE.PMREMGenerator(r)
  pmrem.compileEquirectangularShader()
  const equirect = bgTexture ? plateEquirect(bgTexture.image as HTMLImageElement) : whiteEquirect()
  equirect.needsUpdate = true
  equirect.mapping = THREE.EquirectangularReflectionMapping
  envRT = pmrem.fromEquirectangular(equirect)
  equirect.dispose()
  pmrem.dispose() // it keeps a scratch target as big as the result, and only runs per plate
  scene.environment = envRT.texture
  scene.environmentIntensity = env.value
}

function initContactShadow() {
  contactRT = new THREE.WebGLRenderTarget(CONTACT_RES, CONTACT_RES)
  contactRT.texture.generateMipmaps = false
  contactRTBlur = new THREE.WebGLRenderTarget(CONTACT_RES, CONTACT_RES)
  contactRTBlur.texture.generateMipmaps = false

  contactGroup = new THREE.Group()
  contactGroup.visible = false
  scene.add(contactGroup)

  // 1×1 plane lying in XZ; scaled to the object footprint at render time. This geometry maps
  // u→+X and v→+Z, exactly how contactCam (looking up, up-vector +Z) records the footprint.
  // Its winding faces DOWN, so it draws with BackSide — rotating it face-up instead would
  // mirror Z and land the shadow front-to-back reversed (test_contact_shadow.mjs).
  const geo = new THREE.PlaneGeometry(1, 1).rotateX(Math.PI / 2)
  contactPlane = new THREE.Mesh(
    geo,
    new THREE.MeshBasicMaterial({
      map: contactRT.texture, transparent: true, depthWrite: false, opacity: 1,
      side: THREE.BackSide,
    })
  )
  contactPlane.renderOrder = 2
  contactPlane.position.y = 0.001 // hair above the floor so it never z-fights the grid
  contactGroup.add(contactPlane)

  contactBlurPlane = new THREE.Mesh(geo)
  contactBlurPlane.visible = false
  contactGroup.add(contactBlurPlane)

  // Looks straight up from y=0; near/far span the object's height, set per render.
  contactCam = new THREE.OrthographicCamera(-0.5, 0.5, 0.5, -0.5, 0, 1)
  contactCam.rotation.x = Math.PI / 2
  contactGroup.add(contactCam)

  // MeshDepthMaterial patched to paint black with distance-faded alpha (near = dark).
  contactDepthMat = new THREE.MeshDepthMaterial()
  // Depth testing is what makes this an AO footprint rather than a silhouette: the camera
  // looks UP, so nearest = closest to the ground, and each texel keeps the LOWEST surface
  // above it. Without it the material is opaque-with-NormalBlending, which three resolves to
  // NoBlending, so the last-drawn fragment simply overwrites — and three sorts opaque draws
  // front-to-back, i.e. the HIGHEST geometry last. A cape hanging over the boots then erases
  // their contact and stamps its own faint silhouette instead (test_contact_shadow.html).
  contactDepthMat.depthTest = true
  contactDepthMat.depthWrite = true
  // Both sides, because an object that goes THROUGH the floor is seen from inside by this
  // camera: a back face first means the floor point is inside the object, i.e. the
  // intersection, which is exactly what has to cast (src/contact_shadow.ts). Standing on the
  // floor, back faces are discarded and nothing changes.
  contactDepthMat.side = THREE.DoubleSide
  const darkness = { value: contactStr.value }
  const slabN = { value: 1 }, sunk = { value: 0 }
  Object.assign((contactDepthMat as any).userData, { darkness, slabN, sunk })
  contactDepthMat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, { darkness, slabN, sunk })
    shader.fragmentShader = CONTACT_FRAG_UNIFORMS + shader.fragmentShader.replace(CONTACT_FRAG_FIND, CONTACT_FRAG)
  }

  const blurUniforms = () => ({ tDiffuse: { value: null }, amount: { value: 1 / CONTACT_RES } })
  contactHBlur = new THREE.ShaderMaterial({ uniforms: blurUniforms(), vertexShader: BLUR_VERT, fragmentShader: blurFrag('x') })
  contactVBlur = new THREE.ShaderMaterial({ uniforms: blurUniforms(), vertexShader: BLUR_VERT, fragmentShader: blurFrag('y') })
}

/** Centre the contact rig under the object and size it to the footprint. y stays at the
 *  fSpy floor (0), so the shadow lands on the ground even as the object floats/scales. */
function updateContactBounds() {
  if (!contactGroup || !contactCam || !contactPlane || !contactBlurPlane || !model) return
  const box = modelBox()
  if (box.isEmpty()) return
  const c = box.getCenter(new THREE.Vector3())
  const size = box.getSize(new THREE.Vector3())
  const foot = Math.max(size.x, size.z) * 1.15 + 0.02
  // AO-style contact: only the thin slab just above the object's base casts. Everything higher
  // is clipped, so a tilted blade contributes its tip rather than sweeping its whole outline
  // across the floor.
  // The slab is measured from box.min.y, not from the floor: a model whose feet do not sit
  // exactly on y=0 would otherwise lose its shadow entirely (measured: alpha 0 once lifted by
  // more than the slab). Anchoring it to the base keeps the contact and lets it fade with
  // height, which is what leaving the ground should look like.
  // Capped at the model's own height: a slab taller than the object is just its full silhouette.
  const range = contactRange(box.min.y, box.max.y, contactSlab.value)
  const u = (contactDepthMat as any)?.userData
  if (u) { u.slabN.value = range.slabN; u.sunk.value = range.sunk ? 1 : 0 }
  contactGroup.position.set(c.x, 0, c.z)
  contactCam.left = -foot / 2; contactCam.right = foot / 2
  contactCam.top = foot / 2; contactCam.bottom = -foot / 2
  contactCam.far = range.far
  contactCam.updateProjectionMatrix()
  contactPlane.scale.set(foot, 1, foot)
  contactBlurPlane.scale.set(foot, 1, foot)
}

function blurContact(amount: number) {
  const r = renderer.value
  if (!r || !contactBlurPlane || !contactHBlur || !contactVBlur || !contactRT || !contactRTBlur || !contactCam) return
  contactBlurPlane.visible = true
  contactBlurPlane.material = contactHBlur
  contactHBlur.uniforms.tDiffuse.value = contactRT.texture
  contactHBlur.uniforms.amount.value = amount / CONTACT_RES
  r.setRenderTarget(contactRTBlur)
  r.render(contactBlurPlane, contactCam)
  contactBlurPlane.material = contactVBlur
  contactVBlur.uniforms.tDiffuse.value = contactRTBlur.texture
  contactVBlur.uniforms.amount.value = amount / CONTACT_RES
  r.setRenderTarget(contactRT)
  r.render(contactBlurPlane, contactCam)
  contactBlurPlane.visible = false
}

/** Render the grounding shadow into contactRT. Splats have no mesh depth → skipped. */
function renderContactShadow() {
  const r = renderer.value
  if (!r || !contactGroup || !contactCam || !contactDepthMat || !contactRT || !model || modelIsSplat) return
  updateContactBounds()
  ;(contactDepthMat as any).userData.darkness.value = contactStr.value

  const prevRT = r.getRenderTarget()
  const prevClear = r.getClearColor(new THREE.Color())
  const prevAlpha = r.getClearAlpha()
  // Only the object may cast into the map. Everything else in the scene is UI that happens to
  // be 3D — the transform gizmo, the light helpers, the depth range lines — and the override
  // material strips their own look, so they land as plain dark blobs on the floor.
  const wasGrid = grid?.visible; const wasCatcher = shadowCatcher?.visible
  const wasGizmo = !!gizmoHelper?.visible; const wasRange = !!rangeGizmo?.visible
  const wasHelpers = helpersVisible()
  if (grid) grid.visible = false
  if (shadowCatcher) shadowCatcher.visible = false
  if (gizmoHelper) gizmoHelper.visible = false
  if (rangeGizmo) rangeGizmo.visible = false
  setHelpersVisible(false)
  // Keep the group visible so the blur plane (its child) can render; hide only the
  // display plane so it doesn't capture itself into the depth map.
  contactGroup.visible = true
  if (contactPlane) contactPlane.visible = false

  scene.overrideMaterial = contactDepthMat
  r.setRenderTarget(contactRT)
  r.setClearColor(0x000000, 0) // transparent = no shadow; the depth mat writes black + alpha
  r.clear()
  r.render(scene, contactCam)
  scene.overrideMaterial = null

  blurContact(contactBlur.value)
  blurContact(contactBlur.value * 0.4)

  r.setRenderTarget(prevRT)
  r.setClearColor(prevClear, prevAlpha)
  if (grid) grid.visible = !!wasGrid
  if (shadowCatcher) shadowCatcher.visible = !!wasCatcher
  if (gizmoHelper) gizmoHelper.visible = wasGizmo
  if (rangeGizmo) rangeGizmo.visible = wasRange
  setHelpersVisible(wasHelpers)
  if (contactPlane) contactPlane.visible = true
  contactGroup.visible = contact.value
}

const _fwd = new THREE.Vector3()
const _dir = new THREE.Vector3()
const X_AXIS = new THREE.Vector3(1, 0, 0)

function initRangeGizmo() {
  const geo = new THREE.BufferGeometry().setFromPoints([
    new THREE.Vector3(-0.5, 0, 0),
    new THREE.Vector3(0.5, 0, 0),
  ])
  const line = (color: number) => {
    // depthTest ON. It was off at first so the lines would show over the depth map, and that
    // made them LIE: a line lying on the floor behind the object was painted over it — worst
    // from a top-down view, where the whole floor is behind everything. The depth preview
    // does not need the exception anyway: it clears the buffer after the scene map (unless
    // Occlude is on, where being masked by the foreground is right).
    const l = new THREE.Line(geo, new THREE.LineBasicMaterial({ color }))
    l.renderOrder = 999 // still last, so it wins ties against the grid rather than dropping out
    return l
  }
  nearLine = line(0x4ab4ff)
  farLine = line(0xff5555)
  rangeGizmo = new THREE.Group()
  rangeGizmo.add(nearLine, farLine)
  rangeGizmo.visible = false
  scene.add(rangeGizmo)
}

/** Place one range line where the plane at view distance `d` cuts y=0.
 *  Returns false when there is no line to draw, so the panel can say why. */
function placeRangeLine(l: THREE.Line | null, d: number) {
  if (!l) return false
  const hit = groundHit([camera.position.x, camera.position.y, camera.position.z],
                        [_fwd.x, _fwd.y, _fwd.z], d)
  if (!hit) { l.visible = false; return false }
  l.visible = true
  // A hair above the ground: the grid sits at exactly y=0 too, and two coplanar lines
  // z-fight where they cross. 0.2% of the distance is invisible and settles it.
  l.position.set(hit.point[0], hit.point[1] + d * 0.002, hit.point[2])
  l.quaternion.setFromUnitVectors(X_AXIS, _dir.set(hit.dir[0], hit.dir[1], hit.dir[2]))
  // Long enough to cross the frame at that distance however oblique the ground is.
  l.scale.setScalar(6 * d * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) * camera.aspect)
  return true
}

/** The object's own view-z span — the interval near/far have to bracket. */
function objectZSpan(): { lo: number; hi: number } | null {
  if (!model) return null
  const box = modelBox()
  if (box.isEmpty()) return null
  camera.getWorldDirection(_fwd)
  const span = viewZSpan(
    [box.min.x, box.min.y, box.min.z], [box.max.x, box.max.y, box.max.z],
    [camera.position.x, camera.position.y, camera.position.z], [_fwd.x, _fwd.y, _fwd.z],
  )
  return isFinite(span.lo) && isFinite(span.hi) ? span : null
}

/** Per-frame while the Depth tab is open. Nothing else pays for it. */
function updateDepthGizmo() {
  // So the gizmo and the readout follow the camera even when the preview is off (the
  // beauty view renders through renderFrame, which never touches the range).
  refreshAutoRange()
  const span = objectZSpan() // also refreshes _fwd, which placeRangeLine reads
  objZ.value = span ? `${span.lo.toFixed(2)} – ${span.hi.toFixed(2)}` : ''
  if (!rangeGizmo) return
  rangeGizmo.visible = showRange.value
  if (!showRange.value) { rangeHint.value = ''; return }
  camera.getWorldDirection(_fwd)
  // Both, always — `a || b` would short-circuit and leave the far line unplaced.
  const a = placeRangeLine(nearLine, dNearUI.value)
  const b = placeRangeLine(farLine, dFarUI.value)
  const drawn = a || b
  // Looking (nearly) straight down there is no such line to draw: every point of the floor
  // is at the same view distance. Say it, rather than leave the user hunting for a line.
  rangeHint.value = drawn ? '' : 'ground lines need a less vertical camera'
}

/** Lay the matte into the depth buffer (colour off): occluder-band pixels get depth 0 so the
 *  object is rejected there. Only called in the composite pass when Occlude is on. */
function layBackdropDepth() {
  const r = renderer.value
  if (!r) return
  bgDepthMaterial.colorWrite = false
  r.render(bgDepthScene, bgCamera)
  bgDepthMaterial.colorWrite = true
}

// By default the scene depth never occludes the colour renders (the object composites over
// the backdrop). With Occlude on, the composite pass lays the photo's depth first so nearer
// foreground hides the model. The mask/object pass (drawBackdrop=false) never occludes — the
// silhouette must stay whole.
/** Copy the lens's pose and its footprint at the orbit target onto the ortho twin. Matching
 *  the frustum to what the lens sees AT THAT DISTANCE is what makes the switch seamless: the
 *  plane you are looking at keeps its size, only the convergence goes away.
 *
 *  Called at render time, not once on entry: near/far are rewritten by the depth pass and the
 *  aspect by capture(), and the twin has to carry both. */
function syncOrthoCam() {
  const dist = camera.position.distanceTo(controls?.target ?? new THREE.Vector3()) || 1
  const { halfW, halfH } = orthoFrustum(camera.fov, camera.aspect, dist)
  orthoCam.position.copy(camera.position)
  orthoCam.quaternion.copy(camera.quaternion)
  orthoCam.up.copy(camera.up)
  orthoCam.left = -halfW
  orthoCam.right = halfW
  orthoCam.top = halfH
  orthoCam.bottom = -halfH
  orthoCam.near = camera.near
  orthoCam.far = camera.far
  orthoCam.zoom = camera.zoom
  orthoCam.updateProjectionMatrix()
  orthoCam.updateMatrixWorld()
}

/** The camera the viewport (and therefore the export) draws through. */
function viewCam(): THREE.Camera {
  if (!orthoView.value) return camera
  syncOrthoCam()
  return orthoCam
}

/** Enter/leave the orthographic axis view. Turning the camera away leaves it: the lens is what
 *  the node is really for, so ortho is a look, not a mode you can forget you left on.
 *
 *  It is TURNING that ends it, not any interaction. The first cut listened to OrbitControls'
 *  'start', which fires on pointerdown before TransformControls has claimed the drag — so
 *  grabbing the object's gizmo dropped you back into perspective (reported). Watching the
 *  orientation itself also leaves dolly and pan inside the ortho view, which is what you want
 *  while lining something up: zoom in on a straight-on face without losing the projection. */
function setOrthoView(on: boolean) {
  if (orthoView.value === on) return
  orthoView.value = on
  if (on) { orthoAim.copy(camera.quaternion); syncOrthoCam() }
  // The gizmo has to pick through the same projection it is drawn in, or dragging drifts.
  if (transformControls) transformControls.camera = on ? orthoCam : camera
  status.value = on ? 'Ortho view — moving the camera returns to the lens' : ''
}

function renderFrame(drawBackdrop = true, cut = drawBackdrop && sliceActive()) {
  sliceOn = cut
  syncMaskOverlay()
  applyClipPlanes()
  // The grips are sized by their distance to the camera, so they have to be re-parked whenever
  // the view moves, not only when the box changes.
  if (cropOn.value) updateCropHandles()
  const r = renderer.value
  if (!r) return
  r.autoClear = false
  r.clear()
  if (drawBackdrop) {
    const tone = r.toneMapping
    r.toneMapping = THREE.NoToneMapping
    r.render(bgScene, bgCamera)
    r.toneMapping = tone
  }
  const occluding = drawBackdrop && occlude.value && !!sceneDepthTexture
  if (occluding) layBackdropDepth()
  const unmark = sliceMark(r, occluding)
  r.render(scene, viewCam())
  if (!floorClip.value && model && !modelIsSplat) drawOverFloor(r, occluding)
  unmark?.()
  r.autoClear = true
  sliceOn = false
}

/** Repaint the scene on top of the floor layers, which is what puts the object back where they
 *  covered it. A splat skips this: drawing it twice would thicken its soft edges, and with the
 *  catcher's depth write off nothing covers it in the first place. */
function drawOverFloor(r: THREE.WebGLRenderer, occluding: boolean) {
  const floor = [grid, shadowCatcher, contactGroup].filter(Boolean) as THREE.Object3D[]
  const shown = floor.map((o) => o.visible)
  floor.forEach((o) => { o.visible = false })
  r.shadowMap.autoUpdate = false // same frame, same shadows
  r.clearDepth()
  // The clear also wiped the photo's depth: lay it back, or the repaint ignores Occlude.
  if (occluding) layBackdropDepth()
  r.render(scene, viewCam())
  r.shadowMap.autoUpdate = true
  floor.forEach((o, i) => { o.visible = shown[i] })
}

// ── Ghost view (camera pins) ──────────────────────────────────────────────
// Two buffers and one composite (src/ghost_edges.ts): the object alone, and what its edges are
// measured on. Drawn only from loop(); capture() calls renderFrame() and never comes here.
let ghostRT: THREE.WebGLRenderTarget | null = null
let auxRT: THREE.WebGLRenderTarget | null = null
let backRT: THREE.WebGLRenderTarget | null = null
const auxMat = new THREE.ShaderMaterial({ vertexShader: AUX_VERT, fragmentShader: AUX_FRAG, side: THREE.DoubleSide, clipping: true })
const auxFlatMat = new THREE.ShaderMaterial({ vertexShader: AUX_VERT, fragmentShader: AUX_FRAG, side: THREE.DoubleSide, clipping: true, defines: { FLAT: 1 } })
// The back layer: the same aux, peeled against the front one (both share these uniforms).
const peelUniforms = { tFront: { value: null as THREE.Texture | null }, peelTexel: { value: new THREE.Vector2() }, peelSlack: { value: 0 } }
const peelMat = new THREE.ShaderMaterial({ vertexShader: AUX_VERT, fragmentShader: AUX_FRAG, side: THREE.DoubleSide, clipping: true, defines: { PEEL: 1 }, uniforms: peelUniforms })
const peelFlatMat = new THREE.ShaderMaterial({ vertexShader: AUX_VERT, fragmentShader: AUX_FRAG, side: THREE.DoubleSide, clipping: true, defines: { PEEL: 1, FLAT: 1 }, uniforms: peelUniforms })
const ghostMat = new THREE.ShaderMaterial({
  uniforms: {
    tGhost: { value: null }, tAux: { value: null }, texel: { value: new THREE.Vector2() },
    tBack: { value: null }, back: { value: false }, backColor: { value: new THREE.Color(0.35, 0.75, 1) },
    thick: { value: 1 }, opacity: { value: 0.35 }, depthThr: { value: 0 }, normalThr: { value: 0 },
    splat: { value: false }, logNear: { value: 0 }, logFar: { value: 1 },
    edgeColor: { value: new THREE.Color(1, 0.85, 0) }, lineart: { value: false },
  },
  vertexShader: COMPOSITE_VERT, fragmentShader: COMPOSITE_FRAG,
  transparent: true, depthTest: false, depthWrite: false,
})
const ghostQuad = new THREE.Scene()
ghostQuad.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), ghostMat))

/** A splat has no surface to give a normal, so its aux pass is depth only: a second
 *  SparkRenderer in a scene of its own, with a SplatMesh that SHARES the packed data and a
 *  modifier writing Spark's log-normalised depth as colour. Swapping a modifier on the one mesh
 *  between two renders does not work: Spark regenerates on the NEXT render (measured), so each
 *  pass would show the other's colours. A uniform near/far change has the same one-render lag,
 *  which is why the decode uses the range of the previous render. */
let splatAux: {
  src: any; scene: THREE.Scene; spark: any; mesh: any; zN: any; zF: any
  edit: any; sdf: any; used: [number, number]
} | null = null
function disposeSplatAux() {
  if (!splatAux) return
  splatAux.spark.dispose?.()
  splatAux.mesh.packedSplats = undefined // shared with the visible mesh: not ours to free
  splatAux.mesh.dispose?.()
  splatAux = null
}
function ensureSplatAux(src: any) {
  if (splatAux?.src === src) return splatAux!
  disposeSplatAux()
  const { SplatMesh, SparkRenderer, dyno } = sparkMod
  const scn = new THREE.Scene()
  const spark = new SparkRenderer({ renderer: renderer.value })
  const mesh = new SplatMesh({ packedSplats: src.packedSplats })
  mesh.matrixAutoUpdate = false
  scn.add(spark, mesh)
  const zN = dyno.dynoFloat(0.1), zF = dyno.dynoFloat(10)
  mesh.enableWorldToView = true
  mesh.worldModifier = dyno.dynoBlock({ gsplat: dyno.Gsplat }, { gsplat: dyno.Gsplat }, ({ gsplat }: any) => {
    let { center } = dyno.splitGsplat(gsplat).outputs
    center = mesh.context.worldToView.apply(center)
    const d = dyno.normalizedDepth(dyno.neg(dyno.split(center).outputs.z), zN, zF)
    return { gsplat: dyno.combineGsplat({ gsplat, r: d, g: d, b: d }) }
  })
  mesh.updateGenerator()
  // Its own copy of the crop: the visible mesh's edit can only have one parent.
  const { edit, sdf } = makeCropEdit()
  mesh.add(edit)
  splatAux = { src, scene: scn, spark, mesh, zN, zF, edit, sdf, used: [0.1, 10] }
  return splatAux!
}
function renderSplatAux(r: THREE.WebGLRenderer, sm: any) {
  const a = ensureSplatAux(sm)
  a.mesh.matrix.copy(sm.matrixWorld)
  a.edit.visible = cropOn.value
  if (cropBoxObj) {
    a.sdf.position.copy(cropBoxObj.position)
    a.sdf.quaternion.copy(cropBoxObj.quaternion)
    a.sdf.scale.copy(cropBoxObj.scale)
  }
  // Tight range around the object: Spark keeps colour in 8 bits, so the range IS the precision.
  // With the crop on, around the crop: a MoGe-scale splat reaches far past what is kept, and
  // spreading 256 steps over all of it would band at the default threshold.
  const box = cropOn.value && cropBoxObj
    ? new THREE.Box3(new THREE.Vector3(-1, -1, -1), new THREE.Vector3(1, 1, 1)).applyMatrix4(cropBoxObj.matrixWorld)
    : modelBox()
  const sphere = box.getBoundingSphere(new THREE.Sphere())
  const dist = camera.position.distanceTo(sphere.center)
  const n = Math.max(1e-3, dist - sphere.radius * 1.1)
  const f = dist + sphere.radius * 1.1
  const [pn, pf] = a.used
  ghostMat.uniforms.logNear.value = Math.log2(pn + 1)
  ghostMat.uniforms.logFar.value = Math.log2(pf + 1)
  if (Math.abs(n - a.zN.value) > 1e-6 || Math.abs(f - a.zF.value) > 1e-6) {
    a.zN.value = n
    a.zF.value = f
    a.mesh.updateVersion()
  }
  a.used = [a.zN.value, a.zF.value]
  r.render(a.scene, viewCam())
}

function sizeGhostTargets(w: number, h: number) {
  if (ghostRT?.width === w && ghostRT.height === h) return
  ghostRT?.dispose()
  auxRT?.dispose()
  backRT?.dispose()
  ghostRT = new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType, samples: 4 })
  // No MSAA and nearest: the edges are measured on exact values, not on blends of them.
  const exact = { type: THREE.HalfFloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter }
  auxRT = new THREE.WebGLRenderTarget(w, h, exact)
  backRT = new THREE.WebGLRenderTarget(w, h, exact)
}
function disposeGhost() {
  ghostRT?.dispose()
  auxRT?.dispose()
  backRT?.dispose()
  ghostRT = auxRT = backRT = null
  disposeSplatAux()
}
// Two half-float targets (one 4× MSAA) and maybe a second SparkRenderer: hold them only while
// the view is up.
watch(() => pinMode.value && ghostView.value, (on) => { if (!on) disposeGhost() })

/** What the edges are measured on: auxRT (and backRT, the peeled layer, when `withBack`) for
 *  the current camera. Shared by the ghost view and the lineart export, so the two lines are
 *  the same lines. Returns the visible SplatMesh when the model is a splat. Leaves the render
 *  target set to the last buffer; the caller resets it. */
function renderEdgeBuffers(r: THREE.WebGLRenderer, size: THREE.Vector2, withBack: boolean) {
  // The aux pass is the object and nothing else: a helper there would get outlined too.
  const helpers = helpersVisible()
  setHelpersVisible(false)
  r.setRenderTarget(auxRT)
  r.clear()
  r.shadowMap.autoUpdate = false // same frame, same shadows: the colour pass already drew them
  const sm: any = modelIsSplat ? model!.children.find((c: any) => c.packedSplats) : null
  if (sm) renderSplatAux(r, sm)
  else if (!modelIsSplat) {
    const restore = overrideModelMaterials((m) => (m.geometry.getAttribute('normal') ? auxMat : auxFlatMat))
    r.render(scene, viewCam())
    restore()
    // Hidden contours: one depth peel. A splat has no depth buffer to peel against.
    if (withBack) {
      peelUniforms.tFront.value = auxRT!.texture
      peelUniforms.peelTexel.value.set(1 / size.x, 1 / size.y)
      // ponytail: 1% of the object's radius; a hidden part closer than that behind the skin is lost.
      peelUniforms.peelSlack.value = 0.01 * modelBox().getBoundingSphere(new THREE.Sphere()).radius
      r.setRenderTarget(backRT)
      r.clear()
      const undo = overrideModelMaterials((m) => (m.geometry.getAttribute('normal') ? peelMat : peelFlatMat))
      r.render(scene, viewCam())
      undo()
    }
  }
  r.shadowMap.autoUpdate = true
  setHelpersVisible(helpers)
  return sm
}

function setEdgeUniforms(size: THREE.Vector2, thick: number, sm: any) {
  const u = ghostMat.uniforms
  const t = edgeThresholds(ghostDetail.value)
  u.tAux.value = auxRT!.texture
  u.tBack.value = backRT!.texture
  u.texel.value.set(1 / size.x, 1 / size.y)
  u.thick.value = thick
  u.depthThr.value = t.depthThr
  u.normalThr.value = t.normalThr
  u.splat.value = !!sm
  return u
}

/** Lineart export: the ghost view's contours, white on an opaque black canvas, at the export
 *  size — what a canny / lineart ControlNet wants. Visible edges only (canny never sees through
 *  the object); thresholds follow the ghost view's Detail. Leaves the result on the canvas. */
function renderLineart(r: THREE.WebGLRenderer, width: number, height: number) {
  if (!model) { r.setClearColor(0x000000, 1); r.clear(); return }
  const size = new THREE.Vector2(width, height)
  sizeGhostTargets(width, height)
  r.setClearColor(0x000000, 0)
  const sm = renderEdgeBuffers(r, size, false)
  r.setRenderTarget(null)
  const u = setEdgeUniforms(size, 1, sm)
  u.back.value = false
  u.tGhost.value = null // not read in lineart mode; the old target may be disposed
  u.lineart.value = true
  r.setClearColor(0x000000, 1)
  r.clear()
  const tone = r.toneMapping
  r.toneMapping = THREE.NoToneMapping
  r.render(ghostQuad, bgCamera)
  r.toneMapping = tone
  u.lineart.value = false
  // The buffers were sized for the export; the live ghost view re-sizes them on its next frame.
  if (!(pinMode.value && ghostView.value)) disposeGhost()
}

/** Pin mode with the ghost on draws this instead of renderFrame. The floor layers stay out:
 *  the point is to see the photo, and a grid or a shadow ghosted over it is only noise. */
function renderGhostView() {
  const r = renderer.value
  if (!r || !model) { renderFrame(); return }
  syncMaskOverlay()
  applyClipPlanes()
  if (cropOn.value) updateCropHandles()
  const size = r.getDrawingBufferSize(new THREE.Vector2())
  sizeGhostTargets(size.x, size.y)
  const floor = [grid, shadowCatcher, contactGroup, gizmoHelper, rangeGizmo].filter(Boolean) as THREE.Object3D[]
  const shown = floor.map((o) => o.visible)
  floor.forEach((o) => { o.visible = false })
  const prevClear = r.getClearColor(new THREE.Color())
  const prevAlpha = r.getClearAlpha()
  r.setClearColor(0x000000, 0)
  r.setRenderTarget(ghostRT)
  r.clear()
  r.render(scene, viewCam())
  const sm = renderEdgeBuffers(r, size, ghostBack.value)
  r.setRenderTarget(null)
  floor.forEach((o, i) => { o.visible = shown[i] })
  r.setClearColor(prevClear, prevAlpha)

  const u = setEdgeUniforms(size, Math.max(1, Math.round(r.getPixelRatio())), sm)
  u.tGhost.value = ghostRT!.texture
  u.back.value = ghostBack.value && !modelIsSplat
  u.opacity.value = ghostOpacity.value
  r.autoClear = false
  r.clear()
  const tone = r.toneMapping
  r.toneMapping = THREE.NoToneMapping
  r.render(bgScene, bgCamera)
  r.render(ghostQuad, bgCamera)
  r.toneMapping = tone
  r.autoClear = true
}

/** Swap every model mesh's material for the duration of one render; returns the undo. Only the
 *  model's meshes: helpers run their own updateMatrixWorld that reads material.color. */
function overrideModelMaterials(pick: (m: THREE.Mesh) => THREE.Material) {
  const originals = new Map<THREE.Mesh, THREE.Material | THREE.Material[]>()
  model?.traverse((child) => {
    if (child instanceof THREE.Mesh) {
      originals.set(child, child.material)
      child.material = pick(child)
    }
  })
  return () => originals.forEach((mat, mesh) => { mesh.material = mat })
}

/**
 * The depth render — ONE implementation for the export and for the live preview, so what
 * the Depth tab shows is literally what the depth output will be.
 *
 * With a scene map connected it is the BASE LAYER, drawn verbatim (it arrives already
 * calculated and is the reference), and the object's depth is remapped into ITS
 * dNear/dFar curve and composited on top — the buffer cleared in between so the object
 * wins where it has pixels, mirroring the colour composite. With no map: the same manual
 * range when Manual is on, else MeshDepthMaterial fitted tight around the model (near
 * white / far black), which is the historic behaviour.
 *
 * `forExport` hides the range gizmo; the preview wants it drawn over the map.
 */

/**
 * Whether the depth pass would come out with anything in it.
 *
 * Exactly the two things it draws: the injected scene map, and the model's own
 * meshes. Splats are deliberately not among them — SparkRenderer is hidden for
 * the pass — so a scene holding only a splat is as empty here as one holding
 * nothing, however much of it you can see in the viewport.
 *
 * Only the live preview asks. The export renders the pass regardless: a blank
 * depth map is a legitimate output for a scene with no geometry, and silently
 * substituting the colour frame there would be a lie about what was rendered.
 */
function depthHasSubject(): boolean {
  return !!sceneDepthTexture || (!!model && !modelIsSplat)
}

function renderDepthPass(forExport: boolean) {
  const r = renderer.value
  if (!r) return
  // Also here, not only in renderFrame: capture() can reach this pass without a colour frame
  // in between, and a depth PNG that ignores the crop while the image beside it honours it is
  // the silent kind of wrong. Idempotent — it costs one boolean once the planes are in place.
  applyClipPlanes()
  // Fit HERE, not on a timer: capture() has just switched the camera to the export aspect,
  // so the range is fitted to the camera the depth is actually taken from.
  refreshAutoRange()
  const prevNear = camera.near
  const prevFar = camera.far
  const prevClear = r.getClearColor(new THREE.Color())
  const prevAlpha = r.getClearAlpha()
  const gridWasVisible = !!grid?.visible
  const gizmoWasVisible = !!gizmoHelper?.visible
  // The catcher would read as a huge surface the scene never had (the real ground is
  // already in the photo's own depth), and the grounding shadow is not a depth surface.
  const catcherWasVisible = !!shadowCatcher?.visible
  const contactWasVisible = !!contactGroup?.visible
  const rangeWasVisible = !!rangeGizmo?.visible
  if (grid) grid.visible = false
  if (gizmoHelper) gizmoHelper.visible = false
  if (shadowCatcher) shadowCatcher.visible = false
  if (contactGroup) contactGroup.visible = false
  if (forExport && rangeGizmo) rangeGizmo.visible = false
  setHelpersVisible(false)

  let overrideMat: THREE.Material = meshDepthMaterial
  // Auto implies the range: there is no point fitting a range the pass would ignore.
  if (sceneDepthTexture || depthManual.value || autoZ.value) {
    linearDepthMaterial.uniforms.dNear.value = bgDepthMaterial.uniforms.dNear.value
    linearDepthMaterial.uniforms.dFar.value = bgDepthMaterial.uniforms.dFar.value
    linearDepthMaterial.uniforms.inv.value = sceneDepthInverseSpace.value ? 1 : 0
    overrideMat = linearDepthMaterial
  } else if (model) {
    // Tight near/far only matter for MeshDepthMaterial's window-depth output.
    const box = modelBox()
    if (!box.isEmpty()) {
      const sphere = box.getBoundingSphere(new THREE.Sphere())
      const dist = camera.position.distanceTo(sphere.center)
      camera.near = Math.max(1e-4, dist - sphere.radius)
      camera.far = Math.max(camera.near + 1e-4, dist + sphere.radius)
      camera.updateProjectionMatrix()
    }
  }
  // Splats stay OUT of the depth pass: SparkRenderer extends THREE.Mesh, so the material
  // override would either corrupt its draw or paint coloured splats into the depth PNG.
  // A splat model contributes no depth in v1 — the scene layer still exports.
  const sparkWasVisible = sparkRenderer?.visible ?? false
  if (sparkRenderer) sparkRenderer.visible = false
  const modelWasVisible = model?.visible ?? false
  if (modelIsSplat && model) model.visible = false
  // Override ONLY the model's meshes, not the whole scene: light helpers (RectAreaLightHelper
  // et al.) and the gizmo run their own updateMatrixWorld that reads material.color, which
  // MeshDepthMaterial lacks — swapping their material there throws. Everything non-model is
  // hidden in this pass anyway, so it never needed the depth material.
  const restoreMats = model && !modelIsSplat ? overrideModelMaterials(() => overrideMat) : null
  r.setClearColor(0x000000, 1)
  r.autoClear = false
  r.clear()
  if (sceneDepthTexture) {
    r.render(bgDepthScene, bgCamera)
    // Occlude on: keep the scene depth so the object is depth-tested against it (masked by
    // nearer scene geometry) — the depth output occludes just like the colour composite.
    // Off: clear it so the object always wins (composite-over, the original behaviour).
    if (!occlude.value) r.clearDepth()
  }
  r.render(scene, viewCam())
  r.autoClear = true

  restoreMats?.()
  if (sparkRenderer) sparkRenderer.visible = sparkWasVisible
  if (modelIsSplat && model) model.visible = modelWasVisible
  camera.near = prevNear
  camera.far = prevFar
  camera.updateProjectionMatrix()
  if (grid) grid.visible = gridWasVisible
  if (gizmoHelper) gizmoHelper.visible = gizmoWasVisible
  if (shadowCatcher) shadowCatcher.visible = catcherWasVisible
  if (contactGroup) contactGroup.visible = contactWasVisible
  if (rangeGizmo) rangeGizmo.visible = rangeWasVisible
  setHelpersVisible(true)
  r.setClearColor(prevClear, prevAlpha)
}

// The active LiteGraph canvas zoom. The widget renders at this scale so it stays crisp when
// the graph is zoomed in (the zoom is a CSS transform the renderer can't otherwise see).
function lgScale(): number {
  const a = (window as any).comfyAPI?.app?.app ?? (window as any).app
  const s = a?.canvas?.ds?.scale
  return typeof s === 'number' && s > 0 ? s : 1
}

/** The viewer only draws for a while after something happens: a resting one costs the GPU
 *  nothing, however many of them the workflow has. A second of slack covers damping and Spark,
 *  which sorts in a worker and shows the result on a later frame.
 *  ponytail: wakes come from input and the exposed calls, not from each setter. A state change
 *  with neither stays stale until the pointer crosses the viewer. */
let wakeUntil = 0
function wake(ms = 1000) { wakeUntil = Math.max(wakeUntil, performance.now() + ms) }

let lastScale = 0
function loop() {
  // getDelta() every frame, animating or not: it measures the gap since the LAST call, so
  // asking for it only while animating would hand the first step the whole idle time and
  // snap the camera to the new view instead of turning to it.
  const dt = viewClock.getDelta()
  if (viewHelper?.animating) viewHelper.update(dt)
  controls?.update()
  const flying = !!viewHelper?.animating
  if (orthoView.value) {
    // While flying to the axis the camera is turning on purpose: follow it instead of bailing.
    // `wasFlying` covers the ARRIVAL frame, and it is not a nicety: `animating` goes false
    // inside the very update that takes the last step, so without it that step (up to ~0.1 rad
    // at 60fps) is measured as a user turn and the view drops out of ortho the instant it gets
    // there — which read as "clicking an axis leaves you in perspective" (reported).
    if (flying || wasFlying) orthoAim.copy(camera.quaternion)
    // 1e-3 rad (0.06°) rather than exact: with damping the tail of a previous orbit can still
    // be bleeding off, and that must not read as "the user turned the camera".
    else if (orthoAim.angleTo(camera.quaternion) > 1e-3) setOrthoView(false)
  }
  wasFlying = flying
  if (flying) wake()
  // Re-fit the resolution when the canvas zoom changes — a CSS transform that fires no
  // ResizeObserver, so it must be polled. Reading a number (no layout reflow) is cheap.
  const s = lgScale()
  if (Math.abs(s - lastScale) > 0.001) { lastScale = s; resize() }
  if (performance.now() >= wakeUntil && !(contact.value && contactDirty)) {
    raf = requestAnimationFrame(loop)
    return
  }
  if (pinMode.value) drawPins() // an orbit moves where the model points land
  if (contact.value && contactDirty) { renderContactShadow(); contactDirty = false }
  // The Depth panel shows the depth pass itself rather than a second little canvas: same
  // code as the export, full size, and the range gizmo drawn over it.
  if (pinMode.value && ghostView.value && model) {
    if (rangeGizmo) rangeGizmo.visible = false
    renderGhostView()
  } else if (depthPanelOpen.value) {
    updateDepthGizmo()
    // Only paint the depth pass when it would actually contain something. With
    // nothing to measure it renders a flat void, and a viewport that goes black
    // reads as a broken tab rather than as "there is no geometry here yet" —
    // which is exactly the wrong message while you are still loading a model.
    // Falling back to the normal frame keeps the near/far gizmo on a scene you
    // can see, and the pass takes over by itself the moment there is depth.
    if (depthView.value && depthHasSubject()) renderDepthPass(false)
    else renderFrame()
  } else {
    if (rangeGizmo) rangeGizmo.visible = false
    renderFrame()
  }
  drawViewHelper()
  raf = requestAnimationFrame(loop)
}

// Toggling on/off shows or hides the ground plane; turning on forces a fresh bake.
watch(contact, (on) => {
  if (contactGroup) contactGroup.visible = on
  if (on) contactDirty = true
})
// Darkness/blur/spread changes only need a re-bake, not a transform recompute.
watch([contactStr, contactBlur, contactSlab], () => { contactDirty = true })

/**
 * The box's height comes from CSS (aspect-ratio bound to the width/height widgets), so
 * the element has a natural height derived from its width — the same formula the node
 * entry uses to reserve vertical space (Sigmas Curve architecture: node and content
 * agree by construction, no dependence on the host handing a height down). Bail while
 * the element has no width: sizing the canvas to 1x1 and letting layout see it is what
 * produced a giant square before.
 */
function resize() {
  wake() // setSize clears the canvas, so it has to be drawn again
  const r = renderer.value
  const el = host.value
  if (!r || !el) return
  // Popped out the box no longer derives its height from the node width, so fit the export
  // aspect into whatever the modal gives us. Computed here rather than left to CSS because
  // the renderer needs the number NOW — reading it back off the element would race Vue's
  // style flush, and the fitted size is what we just decided anyway.
  if (popped.value && viewWrap.value) {
    // clientWidth includes the padding that holds the rulers and floats; the picture gets
    // what is left. Floored so a tiny window degrades to a small frame, never a negative one.
    const bw = Math.max(64, viewWrap.value.clientWidth - 2 * FRAME_MARGIN.x)
    const bh = Math.max(64, viewWrap.value.clientHeight - FRAME_MARGIN.top - FRAME_MARGIN.bottom)
    if (bw > 1 && bh > 1) {
      const s = Math.min(bw / props.aspect.w, bh / props.aspect.h)
      fitW.value = Math.floor(props.aspect.w * s)
      fitH.value = Math.floor(props.aspect.h * s)
    }
  } else if (fitW.value) { fitW.value = 0; fitH.value = 0 }
  const w = popped.value && fitW.value ? fitW.value : el.clientWidth
  const h = popped.value && fitH.value ? fitH.value
    : (el.clientHeight || Math.round((w * props.aspect.h) / props.aspect.w))
  if (w < 1 || h < 1) return
  // The displayed size is clientWidth × the LiteGraph canvas zoom (a CSS transform that
  // clientWidth doesn't see). Render at dpr × zoom so the buffer matches the on-screen
  // pixels: crisp at any zoom, and MSAA already smooths the edges. Supersampling on top of it
  // cost four times the memory per viewer. Capped so a big zoom can't allocate a
  // giant target. updateStyle=false keeps the canvas CSS at 100%; only the backing buffer grows.
  const MAX_BUF = 4096
  // In the modal the widget is out of the LiteGraph canvas, so its zoom transform no longer
  // applies — feeding it here would size the buffer for a scale nothing is drawing at.
  const MAX_BUF_SCALE = popped.value ? 1 : lgScale()
  const target = Math.min(window.devicePixelRatio, 2) * MAX_BUF_SCALE
  const ratio = Math.max(0.5, Math.min(target, MAX_BUF / Math.max(w, h)))
  r.setPixelRatio(ratio)
  r.setSize(w, h, false)
  camera.aspect = props.aspect.w / props.aspect.h
  camera.updateProjectionMatrix()
  syncLens()          // a new format turns the same angle into a different focal length
  fitBackground()
}

// width/height folded back from the backend (or edited on the node) re-fit the canvas.
// The CSS aspect-ratio change resizes the host, so the ResizeObserver also fires; this
// watch is the belt for frames where the width happens to stay identical.
watch(() => [props.aspect.w, props.aspect.h], () => resize())

function viewUrl(ref: { filename: string; type: string; subfolder: string }) {
  const q = new URLSearchParams({
    filename: ref.filename,
    type: ref.type,
    subfolder: ref.subfolder || '',
    rand: String(Math.random()),
  })
  return `${props.apiBase}/view?${q}`
}

/** The ONE writer of the backdrop quad's material. The photo draws only when it is wired
 *  AND `showBg` is on; otherwise the flat colour, so a holed mesh still has something
 *  behind it. Everything — viewport and export — goes through this quad, so hiding it
 *  here hides it everywhere. Scale stays with fitBackground: a cover-fit is >= the screen,
 *  and over-scaling a solid colour is invisible. */
function applyBackdrop() {
  if (!bgMesh) return
  const m = bgMesh.material as THREE.MeshBasicMaterial
  const show = !!bgTexture && showBg.value
  m.map = show ? bgTexture : null
  m.color.set(show ? 0xffffff : bgColor.value)
  m.needsUpdate = true
}

const refKey = (ref: { filename: string; type: string; subfolder: string }) =>
  `${ref.type}|${ref.subfolder || ''}|${ref.filename}`

async function setBackground(ref: { filename: string; type: string; subfolder: string } | null) {
  if (ref && bgTexture && refKey(ref) === bgKey) return // the name comes from the pixels
  bgKey = ref ? refKey(ref) : ''
  if (!ref) {
    bgTexture?.dispose()
    bgTexture = null
    hasBgImage.value = false
    bgWired = false        // so re-connecting a plate later counts as a fresh edge
    applyBackdrop()
    bgMesh?.scale.set(1, 1, 1)
    updateEnvironment() // back to the white fill; without this the unwired plate kept lighting
    return
  }
  const texture = await new THREE.TextureLoader().loadAsync(viewUrl(ref))
  texture.colorSpace = THREE.SRGBColorSpace
  bgTexture?.dispose()
  bgTexture = texture
  hasBgImage.value = true
  if (!bgWired) showBg.value = true   // just connected: show it. Before applyBackdrop, which reads it.
  bgWired = true
  applyBackdrop()
  fitBackground()
  updateEnvironment()
}

// Gaussian splats render through Spark (same library the native Load3D uses): a
// SplatMesh is a regular Object3D in our scene, so no conversion to geometry.
// Dynamically imported — GLB-only users never pay for the extra chunk.
const SPLAT_EXTS = /\.(splat|spz|ksplat)$/i

/** PLY is ambiguous: Preview Splat & co. serialise gaussians as .ply too. A splat PLY
 *  declares gaussian properties (f_dc_*, opacity, scale_*) in its ASCII header — read
 *  just the first chunk, never the whole file. */
async function isGaussianPly(url: string): Promise<boolean> {
  const resp = await fetch(url)
  const reader = resp.body?.getReader()
  if (!reader) return false
  const dec = new TextDecoder('ascii')
  let text = ''
  while (text.length < 16384) {
    const { value, done } = await reader.read()
    if (value) text += dec.decode(value, { stream: true })
    if (done || text.includes('end_header')) break
  }
  void reader.cancel().catch(() => {})
  const end = text.indexOf('end_header')
  const header = end >= 0 ? text.slice(0, end) : text
  return /property\s+\S+\s+(f_dc_0|opacity|scale_0)\b/.test(header)
}

/** Log what materials a freshly-loaded model uses — surfaces the "baked / unlit" case. */
function logModelMaterials() {
  if (!model || modelIsSplat) return
  const types = new Set<string>()
  let unlit = 0
  let emissiveBaked = 0
  model.traverse((c) => {
    if (!(c instanceof THREE.Mesh)) return
    const m: any = Array.isArray(c.material) ? c.material[0] : c.material
    if (!m) return
    types.add(m.type)
    if (m.type === 'MeshBasicMaterial') unlit++
    if (m.emissiveMap && !m.map) emissiveBaked++
  })
  console.log(
    `[NKD Preview 3D] model materials: ${[...types].join(', ') || '(none)'}; ` +
    `unlit=${unlit}, emissive-baked=${emissiveBaked}` +
    (unlit || emissiveBaked ? ' — self-lit, will not receive shadows. Try Unbake in the Object panel.' : '')
  )
}

/** Rebuild lit materials from baked/unlit ones so the model responds to lights and shadows.
 *  Reversible: the source material is stashed on the mesh and restored when Unbake is off. */
function applyUnbake() {
  if (!model || modelIsSplat) return
  model.traverse((c) => {
    if (!(c instanceof THREE.Mesh)) return
    const mesh = c as THREE.Mesh
    if (unbake.value) {
      if (!mesh.userData.nkdOrigMat) mesh.userData.nkdOrigMat = mesh.material
      const src: any = Array.isArray(mesh.userData.nkdOrigMat) ? mesh.userData.nkdOrigMat[0] : mesh.userData.nkdOrigMat
      // Use whatever carries the colour — baseColor map first, else the emissive bake.
      const tex = src?.map ?? src?.emissiveMap ?? null
      if (tex) tex.colorSpace = THREE.SRGBColorSpace
      const lit = new THREE.MeshStandardMaterial({
        map: tex,
        color: src?.map ? (src.color?.clone?.() ?? new THREE.Color(0xffffff)) : new THREE.Color(0xffffff),
        vertexColors: !!src?.vertexColors,
        roughness: 0.85,
        metalness: 0.0,
        side: src?.side ?? THREE.FrontSide,
      })
      if (!mesh.geometry.attributes.normal) mesh.geometry.computeVertexNormals() // lit shading needs normals
      mesh.material = lit
    } else if (mesh.userData.nkdOrigMat) {
      ;(mesh.material as THREE.Material)?.dispose?.()
      mesh.material = mesh.userData.nkdOrigMat
      delete mesh.userData.nkdOrigMat
    }
  })
}
watch(unbake, applyUnbake)

/** Fast normal smoothing for millions-of-tris splat meshes. Welds ONLY coincident vertices (a
 *  tiny `cell` epsilon — distinct surface vertices stay distinct, so no blocky "decimation"
 *  look), averaging the area-weighted face normals sharing each position into a true smooth
 *  vertex normal. Then blends the original (faceted) normal toward that smooth one by `blend`
 *  (0..1), so the slider softens facets gradually. One accumulate pass + one write pass. */
function gridSmoothNormals(geo: THREE.BufferGeometry, cell: number, blend: number,
                           alignToOriginal = true) {
  const pos = geo.attributes.position
  if (!geo.attributes.normal) geo.computeVertexNormals() // baseline to blend from
  const na = geo.attributes.normal
  // Read through the accessors rather than .array: GLTFLoader hands back an
  // InterleavedBufferAttribute whenever the glTF packs attributes into one bufferView.
  const P = new Float32Array(pos.count * 3), O = new Float32Array(pos.count * 3)
  for (let i = 0; i < pos.count; i++) {
    P[i * 3] = pos.getX(i); P[i * 3 + 1] = pos.getY(i); P[i * 3 + 2] = pos.getZ(i)
    O[i * 3] = na.getX(i); O[i * 3 + 1] = na.getY(i); O[i * 3 + 2] = na.getZ(i)
  }
  const out = smoothNormalsByPosition(P, geo.index ? geo.index.array : null, O, cell, blend, alignToOriginal)
  geo.setAttribute('normal', new THREE.BufferAttribute(out, 3))
}

/** Weld tolerance for a mesh: small enough to merge only genuinely coincident vertices. */
function weldCell(geo: THREE.BufferGeometry) {
  if (!geo.boundingBox) geo.computeBoundingBox()
  const s = geo.boundingBox!.getSize(new THREE.Vector3())
  return Math.max((Math.max(s.x, s.y, s.z) || 1) * 1e-4, 1e-7)
}

/** Laplacian diffusion of the normal field over an INDEXED mesh: each iteration replaces every
 *  vertex normal with the average of the normals of the triangles it belongs to (its one-ring),
 *  so bumpy normals flatten toward the local surface trend. Reduces GEOMETRIC bumpiness in the
 *  shading, not just faceting. Typed-array only (no Map/strings) → fast. More iterations = softer. */
function laplacianSmoothNormals(geo: THREE.BufferGeometry, iterations: number) {
  const idx = geo.index!
  const tri = idx.array
  const tcount = idx.count / 3
  const vcount = geo.attributes.position.count
  if (!geo.attributes.normal) geo.computeVertexNormals()
  const na = geo.attributes.normal
  const N = new Float32Array(vcount * 3)
  for (let i = 0; i < vcount; i++) { N[i * 3] = na.getX(i); N[i * 3 + 1] = na.getY(i); N[i * 3 + 2] = na.getZ(i) }
  const acc = new Float32Array(vcount * 3)
  for (let it = 0; it < iterations; it++) {
    acc.fill(0)
    for (let t = 0; t < tcount; t++) {
      const a3 = tri[t * 3] * 3, b3 = tri[t * 3 + 1] * 3, c3 = tri[t * 3 + 2] * 3
      const sx = N[a3] + N[b3] + N[c3], sy = N[a3 + 1] + N[b3 + 1] + N[c3 + 1], sz = N[a3 + 2] + N[b3 + 2] + N[c3 + 2]
      acc[a3] += sx; acc[a3 + 1] += sy; acc[a3 + 2] += sz
      acc[b3] += sx; acc[b3 + 1] += sy; acc[b3 + 2] += sz
      acc[c3] += sx; acc[c3 + 1] += sy; acc[c3 + 2] += sz
    }
    for (let i = 0; i < vcount; i++) {
      const i3 = i * 3, x = acc[i3], y = acc[i3 + 1], z = acc[i3 + 2]
      const l = Math.hypot(x, y, z)
      if (l > 1e-9) { N[i3] = x / l; N[i3 + 1] = y / l; N[i3 + 2] = z / l }
    }
  }
  geo.setAttribute('normal', new THREE.BufferAttribute(N, 3))
}

/** Give a mesh that shipped NO normals the smooth shading a DCC's auto-smooth would.
 *
 *  TWO separate defects land here, and only the weld fixes both:
 *
 *  1. No NORMAL attribute. The glTF spec says a client MUST calculate FLAT normals in that case
 *     and GLTFLoader obeys (flatShading, three 0.180 GLTFLoader.js:3581). Hunyuan3D exports
 *     POSITION + TEXCOORD_0 only, so it lands as hard facets.
 *  2. UV seams. The unwrap duplicates every vertex on a seam, and `computeVertexNormals` averages
 *     per INDEX — it cannot cross one. Measured on a Hunyuan head: 64% of the mesh is seam-split
 *     and 12798 co-located pairs ended up with normals more than 10° apart, the worst by 180°.
 *     Those are the patch outlines that survive after (1) is fixed.
 *
 *  So the weld is by POSITION, always — `computeVertexNormals` is not a valid fast path here even
 *  when the index looks shared. `alignToOriginal` is off for the same reason: the pre-weld normal
 *  is the wrong side of the discontinuity being erased. No crease threshold either — measured on
 *  the same mesh, 25% of positions span more than 60°, so three's `toCreasedNormals` default would
 *  leave a quarter of the mesh split (and its hash cell is 51× coarser than the weld used here).
 *
 *  An authored normal set is never second-guessed; only meshes that ship none are touched. */
function applyAutoSmooth() {
  if (!model || modelIsSplat) return
  model.traverse((c) => {
    if (!(c instanceof THREE.Mesh)) return
    const mesh = c as THREE.Mesh
    // Write into the pristine geometry — Smooth may have swapped a clone into mesh.geometry.
    const geo = (mesh.userData.nkdOrigGeom as THREE.BufferGeometry) ?? mesh.geometry
    if (mesh.userData.nkdNoNormals === undefined) mesh.userData.nkdNoNormals = !geo.attributes.normal
    if (!mesh.userData.nkdNoNormals) return
    if (autoSmooth.value) gridSmoothNormals(geo, weldCell(geo), 1, false)
    else geo.deleteAttribute('normal') // back to how it loaded: no normals, flat by spec
    const mat: any = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material
    if (mat) { mat.flatShading = !autoSmooth.value; mat.needsUpdate = true }
  })
}
watch(autoSmooth, () => { applyAutoSmooth(); applySmoothNormals() })

/** Smooth the faceted shading of a splat-derived mesh. Reversible (pristine geometry stashed,
 *  restored at 0). Runs on a clone so the original normals survive. Always uses the grid average:
 *  it welds by POSITION cell, so it works whether or not the mesh is indexed — a "native
 *  computeVertexNormals" fast path silently does nothing when the index doesn't actually share
 *  vertices (the usual splat case), which read as "the slider has no effect". */
function applySmoothNormals() {
  if (!model || modelIsSplat) return
  const amount = smooth.value
  model.traverse((c) => {
    if (!(c instanceof THREE.Mesh)) return
    const mesh = c as THREE.Mesh
    if (!mesh.userData.nkdOrigGeom) mesh.userData.nkdOrigGeom = mesh.geometry
    const orig = mesh.userData.nkdOrigGeom as THREE.BufferGeometry
    if (mesh.geometry !== orig) mesh.geometry.dispose()
    if (amount <= 0) { mesh.geometry = orig; return }
    const g = orig.clone()
    if (g.index) {
      laplacianSmoothNormals(g, Math.max(1, Math.round(amount / 7))) // amount 0..200 → ~1..29 passes
    } else {
      if (!g.boundingBox) g.computeBoundingBox()
      const s = g.boundingBox!.getSize(new THREE.Vector3())
      gridSmoothNormals(g, Math.max((Math.max(s.x, s.y, s.z) || 1) * 1e-4, 1e-7), amount / 100)
    }
    // The lit material must use these vertex normals; unlit (MeshBasic) ignores them → enable Unbake.
    const mat: any = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material
    if (mat && mat.flatShading) { mat.flatShading = false; mat.needsUpdate = true }
    mesh.geometry = g
  })
}

/** Everything a model holds on the GPU: dropping the object frees none of it. Includes what
 *  Unbake and Smooth keep aside. Spark's objects bring their own dispose. */
function disposeModel(obj: THREE.Object3D) {
  obj.traverse((c: any) => {
    c.dispose?.()
    c.geometry?.dispose?.()
    c.userData.nkdOrigGeom?.dispose?.()
    for (const m of [c.material, c.userData.nkdOrigMat].flat()) {
      if (!m) continue
      for (const v of Object.values(m)) if ((v as any)?.isTexture) (v as THREE.Texture).dispose()
      m.dispose?.()
    }
  })
}

/** One load in flight; a newer call wins and the stale one drops its result. */
async function setModel(ref: { filename: string; type: string; subfolder: string } | null) {
  const generation = ++loadGeneration
  if (!ref) return
  const key = refKey(ref)
  if (model && key === loadedModelKey) return
  status.value = 'Loading model…'
  try {
    let loaded: THREE.Object3D
    let loadedIsSplat = false
    const url = viewUrl(ref)
    const isPly = /\.ply$/i.test(ref.filename)
    if (SPLAT_EXTS.test(ref.filename) || (isPly && (await isGaussianPly(url)))) {
      sparkMod = await import('@sparkjsdev/spark')
      const { SplatMesh, SparkRenderer } = sparkMod
      // Spark does NOT auto-create its renderer (checked in the dist): without a
      // SparkRenderer in the scene a SplatMesh loads fine and draws nothing.
      if (!sparkRenderer && renderer.value) {
        sparkRenderer = new SparkRenderer({ renderer: renderer.value })
        scene.add(sparkRenderer)
      }
      const splat = new SplatMesh({ url })
      await splat.initialized
      console.log(`[NKD Preview 3D] splat loaded: ${(splat as any).packedSplats?.numSplats ?? '?'} splats`)
      // Gaussian splats use the OpenCV frame (Y down): flip 180° about X to three's Y-up.
      // On a wrapper group, so Model Info / the Object panel never stomp the correction.
      splat.rotation.x = Math.PI
      loaded = new THREE.Group()
      loaded.add(splat)
      loadedIsSplat = true
    } else if (isPly) {
      throw new Error('PLY without gaussian data — mesh PLY is not supported, use GLB')
    } else {
      loaded = (await new GLTFLoader().loadAsync(url)).scene
    }
    if (generation !== loadGeneration) { disposeModel(loaded); return } // superseded; leave the newer load alone
    disposeMaskOverlay()   // the attribute lived on the old geometry
    // The box and the sdf hung off the model that is going away; the box TRANSFORM is the
    // user's and stays. updateCrop() below re-parents it onto the new model.
    cropBoxObj?.removeFromParent()
    cropEdit = null
    cropSdf = null
    disposeSplatAux() // it shares the leaving splat's buffers
    if (model) {
      pins.value = [] // their points belonged to the model that is leaving
      model.removeFromParent()
      disposeModel(model)
      model = null
    }
    proj = null
    sliceRangeKey = ''
    model = loaded
    modelIsSplat = loadedIsSplat
    modelIsSplatRef.value = loadedIsSplat
    splatBox = null
    splatPoints = null
    model.name = 'NKDModel'
    if (!modelIsSplat) {
      model.traverse((child) => {
        if (child instanceof THREE.Mesh) {
          child.castShadow = true
          // Receive too, or the object shows no self-shadowing (an arm over the body) and the
          // per-light Size (shadow.radius) has nothing to soften on the model itself.
          child.receiveShadow = true
        }
      })
      logModelMaterials()
      applyAutoSmooth() // before Unbake/Smooth: both read the normals this may have just written
      applyUnbake() // re-apply if Unbake was left on for the previous model
      applySmoothNormals()
    }
    ;(modelHolder ?? scene).add(model)
    recomputePivot()
    applyObjectTransform()
    loadedModelKey = key
    buildMirrorGuide()
    updateCrop()
    if (maskPaint.value && modelIsSplat) toggleMaskPaint()
    if (maskPaint.value) ensureMaskAttributes()
    applyPendingMask3d()
    applyLighting() // the key light only casts for meshes
    status.value = ''
  } catch (e: any) {
    if (generation === loadGeneration) status.value = `Model failed: ${e?.message ?? e}`
  }
}

/** A shown photo backdrop wins: tinting the quad would tint the photo. The colour is still
 *  stored, ready for when the image is unwired — or hidden with the toggle. */
function setBgColor(v: string) {
  bgColor.value = v
  applyBackdrop()
}

/** Show/hide the wired plate. The environment is untouched on purpose. */
function toggleBg() {
  showBg.value = !showBg.value
  applyBackdrop()
}

/** Focal length in 35mm-equivalent millimetres — the lens. Short exaggerates perspective,
 *  long compresses it. Matching the plate's lens is what makes a composite sit.
 *  three owns the film-back maths: setFocalLength writes camera.fov and reprojects. */
function setFocal(mm: number) {
  camera.setFocalLength(mm)
  // Show what was ASKED, not the read-back. The mm→fov→mm round trip drifts by up to
  // 4.5e-13 (measured over the field's whole range), which is invisible in the readout
  // but is enough for the ↺ affordance's exact compare to keep showing after you click
  // it. The field has already clamped the value, so this cannot show an unreachable one.
  focal.value = mm
}
/** Distance from the camera to the point it orbits. No state of its own: it IS the camera
 *  position (already serialised), so this ref is only a mirror for the ruler, refreshed on
 *  every OrbitControls change. */
const dolly = ref(1)
function syncDolly() { if (controls) dolly.value = camera.position.distanceTo(controls.target) }
function setDolly(d: number) {
  if (!controls || camLocked.value || !(d > 0)) return
  const dir = camera.position.clone().sub(controls.target)
  if (dir.lengthSq() < 1e-12) dir.set(0, 0, 1)
  camera.position.copy(controls.target).addScaledVector(dir.normalize(), d)
  controls.update() // fires 'change': lighting, wake and the mirror all follow
  dolly.value = d   // what was asked, not the re-measured distance (same reason as setFocal)
}
const nodeLine = computed(() =>
  `${focal.value.toFixed(0)} mm · roll ${roll.value.toFixed(0)}° · camera ${camLocked.value ? 'locked' : 'free'}`)

/** camera.fov is the truth; refresh the mm mirror from it. Must run whenever the ASPECT
 *  changes too, not just the angle: the same fov on a different format is a different
 *  focal length. */
function syncLens() { focal.value = camera.getFocalLength() }

/** Tilt the horizon. The view axis is the roll axis, so the direction is read from the
 *  camera itself and stays valid wherever the orbit has taken it. */
function applyRoll(v = roll.value) {
  roll.value = v
  const dir = camera.getWorldDirection(new THREE.Vector3())
  camera.up.set(0, 1, 0).applyAxisAngle(dir, THREE.MathUtils.degToRad(v))
  if (controls) controls.update()
  else camera.lookAt(0, 0, 0)
}

/** Signed roll baked into camera.quaternion: the angle about the view axis from the
 *  world-up reference to the camera's own up. Degenerate looking straight up or down —
 *  no horizon to tilt — so the current value is kept. */
function rollFromCamera(): number {
  const dir = camera.getWorldDirection(new THREE.Vector3())
  const ref = new THREE.Vector3(0, 1, 0).addScaledVector(dir, -dir.y)
  if (ref.lengthSq() < 1e-8) return roll.value
  ref.normalize()
  const up = new THREE.Vector3(0, 1, 0).applyQuaternion(camera.quaternion)
  const sin = new THREE.Vector3().crossVectors(ref, up).dot(dir)
  return THREE.MathUtils.radToDeg(Math.atan2(sin, ref.dot(up)))
}

function applyCameraInfo(info: any) {
  if (!info?.position) return
  camera.position.set(info.position.x, info.position.y, info.position.z)
  if (info.quaternion) {
    camera.quaternion.set(info.quaternion.x, info.quaternion.y, info.quaternion.z, info.quaternion.w)
  }
  if (typeof info.fov === 'number') { camera.fov = info.fov; syncLens() }  // the wire format stays degrees
  if (typeof info.zoom === 'number') camera.zoom = info.zoom
  camera.updateProjectionMatrix()
  if (controls && info.target) {
    controls.target.set(info.target.x, info.target.y, info.target.z)
  }
  // A dutch angle in the injected quaternion would be wiped by the lookAt() inside
  // controls.update(), which rebuilds the orientation from camera.up. Read the roll back
  // out of the quaternion and let the same up-vector path carry it (applyRoll updates too).
  applyRoll(info.quaternion ? rollFromCamera() : roll.value)
  applyLighting() // the camera-relative key light must follow the injected yaw
}

function applyModelInfo(list: any) {
  const t = Array.isArray(list) ? list[0] : list
  if (!t || !model) return
  if (t.position) model.position.set(t.position.x, t.position.y, t.position.z)
  if (t.quaternion) model.quaternion.set(t.quaternion.x, t.quaternion.y, t.quaternion.z, t.quaternion.w)
  if (t.scale) model.scale.set(t.scale.x, t.scale.y, t.scale.z)
  // The inner placement moved — the bbox (and so the pivot) moved with it.
  recomputePivot()
  applyObjectTransform()
}

// ── Object transform (pivot-aware) ──────────────────────────────────────────
// Model Info's transform stays on the model; the user's lives on pivotGroup as
// world = T(pos) ∘ [rotate/scale about pivotP]. 'bottom' pivots at the bbox's
// floor centre, so a grounded object scales up without leaving the ground.

/** The model's own world bbox. The crop box and the mirror guide hang off `model` to inherit its
 *  placement, and setFromObject counts every descendant, hidden or not, so measuring with them
 *  attached reads the crop's unit box as the object: Fit, the pivot, framing, the contact shadow
 *  and depth near/far all landed on ±1 instead of the mesh. Every measurement goes through here.
 *  A splat has no geometry for setFromObject to find, so its box comes from Spark instead. */
function modelBox(): THREE.Box3 {
  const m = model!
  if (modelIsSplat) {
    const c = contentBox()
    return c ? c.applyMatrix4(m.matrixWorld) : new THREE.Box3()
  }
  const aside = [cropBoxObj, mirrorLine].filter((o) => o?.parent === m) as THREE.Object3D[]
  m.remove(...aside)
  const box = new THREE.Box3().setFromObject(m)
  if (aside.length) m.add(...aside)
  return box
}

/** Model bbox in group-local space: measured with the group forced to identity,
 *  because Box3.setFromObject works off world matrices. */
/** The model's bbox in MODEL space — the frame pivotP lives in. Box3.setFromObject works off
 *  world matrices, so both the group AND the holder's pivot offset have to be neutralised, or
 *  the measurement would chase the very pivot it is about to define. */
function localBox(): THREE.Box3 | null {
  const g = pivotGroup
  if (!g || !model) return null
  const saved = { p: g.position.clone(), q: g.quaternion.clone(), s: g.scale.clone() }
  const savedHolder = modelHolder?.position.clone()
  g.position.set(0, 0, 0)
  g.quaternion.identity()
  g.scale.set(1, 1, 1)
  modelHolder?.position.set(0, 0, 0)
  modelHolder?.quaternion.identity()
  g.updateMatrixWorld(true)
  const box = modelBox()
  g.position.copy(saved.p)
  g.quaternion.copy(saved.q)
  g.scale.copy(saved.s)
  if (savedHolder) modelHolder!.position.copy(savedHolder)
  modelHolder?.quaternion.copy(originQ)
  g.updateMatrixWorld(true)
  return box.isEmpty() ? null : box
}

function recomputePivot() {
  if (!pivotGroup || !model) return
  if (pivotMode.value === 'origin') {
    pivotP.set(0, 0, 0)
    return
  }
  if (pivotMode.value === 'custom') {
    pivotP.copy(pivotCustom) // placed by hand; a bbox says nothing about it
    return
  }
  const box = localBox()
  if (!box) {
    pivotP.set(0, 0, 0)
    return
  }
  box.getCenter(pivotP)
  if (pivotMode.value === 'bottom') pivotP.y = box.min.y
}

function applyObjectTransform() {
  const g = pivotGroup
  if (!g) return
  const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(
    THREE.MathUtils.degToRad(objRot.x),
    THREE.MathUtils.degToRad(objRot.y),
    THREE.MathUtils.degToRad(objRot.z)
  ))
  const s = Math.max(0.001, objScale.value)
  g.quaternion.copy(q)
  g.scale.setScalar(s)
  // The group IS the pivot: it goes to the pivot's world place, the model hangs at -pivot.
  g.position.set(objPos.x + pivotP.x, objPos.y + pivotP.y, objPos.z + pivotP.z)
  // The holder turns the model by the origin's orientation about the pivot: -(originQ·p).
  modelHolder?.quaternion.copy(originQ)
  modelHolder?.position.copy(pivotP).applyQuaternion(originQ).multiplyScalar(-1)
  contactDirty = true // the footprint moved — re-bake the grounding shadow
  // The clip planes are WORLD space: the model just moved under them.
  if (cropOn.value) updateCrop()
}

/** Where the object sits, independent of the pivot. Capture it, move the pivot, restore it:
 *  that is the whole trick, and it is exact instead of a fold-back estimate (the old one
 *  ignored the q·s term and drifted on a rotated or scaled object). */
function objectBaseNow(): V3 | null {
  const g = pivotGroup
  if (!g) return null
  return objectBase(g.position, pivotP, objectQ(), g.scale.x)
}

/** The object's own world orientation: the group's (origin's) times the holder's. The pivot
 *  math only ever needs this product — world(x) = q·originQ·s·(x − p) + p + t. */
function objectQ(): Quat {
  return pivotGroup!.quaternion.clone().multiply(originQ).toArray() as Quat
}

/** Re-derive Pos so the object stays exactly put after `mutate` has moved the pivot. */
function repivot(mutate: () => void) {
  const g = pivotGroup
  const base = objectBaseNow()
  mutate()
  if (!g || !base) { applyObjectTransform(); return }
  const o = objPosition(base, pivotP, objectQ(), g.scale.x)
  objPos.x = +o.x.toFixed(4)
  objPos.y = +o.y.toFixed(4)
  objPos.z = +o.z.toFixed(4)
  applyObjectTransform()
}

function setPivotMode(m: 'bottom' | 'center' | 'origin' | 'custom') {
  // Switching pivot must not move the object. Only future edits feel the change.
  repivot(() => { pivotMode.value = m; recomputePivot() })
}

/** Alt: drag the gizmo itself and leave the object behind.
 *
 *  No second handle is needed — the gizmo is already ON the pivot, because that is where the
 *  group's origin is. Dragging it moves the group; holding the object's `base` fixed then says
 *  what pivot that implies (pivotFromGroup), and the holder's -pivot offset puts the model
 *  straight back where it was. Net effect: the gizmo moves, nothing else does.
 *
 *  With the rotate gizmo, Alt turns the origin's AXES instead (Blender's "affect only origins"):
 *  the group rotates, the holder takes the inverse, and the object stays where it was. Scale
 *  has no origin equivalent, so Alt+scale falls back to moving the point. */
let pivotDragBase: V3 | null = null
let originDragQ: THREE.Quaternion | null = null // object orientation held while the origin turns
function setPivotEdit(on: boolean) {
  if (on === pivotEdit.value) return
  if (gizmoDragging) return // switching what a live drag means tears the drag apart
  if (on && (gizmoMode.value === 'off' || gizmoLightId.value != null || gizmoTargetId.value != null)) return
  if (!transformControls || !pivotGroup) return
  pivotEdit.value = on
  const spin = on && gizmoMode.value === 'rotate'
  pivotDragBase = on ? objectBaseNow() : null
  originDragQ = spin ? new THREE.Quaternion().fromArray(objectQ()) : null
  transformControls.setMode(on ? (spin ? 'rotate' : 'translate') : (gizmoMode.value === 'off' ? 'translate' : gizmoMode.value))
  status.value = on ? (spin ? 'Alt — rotating the object origin' : 'Alt — moving the object origin') : ''
}

function resetTransform() {
  objPos.x = objPos.y = objPos.z = 0
  objRot.x = objRot.y = objRot.z = 0
  objScale.value = 1
  // Unlike a hand-placed pivot, a turned origin DOES move the object at Rot 0 — so it goes too.
  originQ.identity()
  applyObjectTransform() // the pivot is not a transform — a hand-placed one survives
}

/** Fit to the ground, like the new frontend's 3D viewer: biggest dimension normalised to
 *  FIT_SIZE and the bbox's floor centre dropped on the origin. Generated meshes come in at
 *  arbitrary scale and offset, and that is the state everything else here assumes. */
const FIT_SIZE = 2 // world units, against a 10-unit grid
function fitToGround() {
  const box = localBox()
  if (!box) return
  const size = box.getSize(new THREE.Vector3())
  const maxd = Math.max(size.x, size.y, size.z)
  if (!(maxd > 0)) return
  objRot.x = objRot.y = objRot.z = 0
  originQ.identity()
  objScale.value = FIT_SIZE / maxd
  pivotMode.value = 'bottom' // direct: repivot would preserve the placement we're replacing
  recomputePivot()
  // World pivot = pivotP + Pos (the group's own position), so this drops the bbox's floor
  // centre exactly on the origin. NOT Pos = 0: that would leave it wherever it was authored.
  objPos.x = -pivotP.x
  objPos.y = -pivotP.y
  objPos.z = -pivotP.z
  applyObjectTransform()
}

// The gizmo drags pivotGroup directly. Decompose its pose back into the panel values so the
// two never diverge, inverting applyObjectTransform's position formula so a later panel edit
// (which re-runs that formula) reproduces the exact same pose — no jump.
function readbackGizmo() {
  // The gizmo may be dragging a light's aim target — route the position into tx/ty/tz.
  if (gizmoTargetId.value != null) {
    const e = lightObjs.get(gizmoTargetId.value)
    const cfg = lights.find((c) => c.id === gizmoTargetId.value)
    if (e?.target && cfg) {
      cfg.tx = +e.target.position.x.toFixed(3)
      cfg.ty = +e.target.position.y.toFixed(3)
      cfg.tz = +e.target.position.z.toFixed(3)
      applyLightCfg(cfg)
    }
    return
  }
  // The gizmo may be dragging a light body instead of the object — route the position back.
  if (gizmoLightId.value != null) {
    const e = lightObjs.get(gizmoLightId.value)
    const cfg = lights.find((c) => c.id === gizmoLightId.value)
    if (e && cfg) {
      cfg.x = +e.light.position.x.toFixed(3)
      cfg.y = +e.light.position.y.toFixed(3)
      cfg.z = +e.light.position.z.toFixed(3)
      applyLightCfg(cfg) // re-aim at the origin + refresh helper/caster
    }
    return
  }
  // The gizmo may be moving the crop box. Its transform IS the crop's state, so there is
  // nothing to copy anywhere: just rebuild the planes and the sdf from where it now sits.
  if (cropOn.value && cropBoxObj && transformControls?.object === cropBoxObj) {
    updateCrop()
    return
  }
  const g = pivotGroup
  if (!g) return
  // Alt: the drag moved the pivot, not the object. Read the pivot it implies and undo the
  // group's move on the model side, so the object never budges.
  // Alt + rotate: the group (the origin's axes) turned; give the holder the rest of the object's
  // held orientation, so q·originQ — and with it every point of the object — is unchanged.
  if (pivotEdit.value && originDragQ) {
    const e = new THREE.Euler().setFromQuaternion(g.quaternion, 'XYZ')
    objRot.x = +THREE.MathUtils.radToDeg(e.x).toFixed(2)
    objRot.y = +THREE.MathUtils.radToDeg(e.y).toFixed(2)
    objRot.z = +THREE.MathUtils.radToDeg(e.z).toFixed(2)
    applyObjectTransform() // writes the ROUNDED Rot back, so derive the holder from that
    originQ.copy(g.quaternion).invert().multiply(originDragQ)
    applyObjectTransform()
    return
  }
  if (pivotEdit.value && pivotDragBase) {
    const q = objectQ()
    const np = pivotFromGroup(g.position, pivotDragBase, q, g.scale.x)
    pivotCustom.set(np.x, np.y, np.z)
    pivotMode.value = 'custom'
    pivotP.copy(pivotCustom)
    const o = objPosition(pivotDragBase, pivotP, q, g.scale.x)
    objPos.x = +o.x.toFixed(4)
    objPos.y = +o.y.toFixed(4)
    objPos.z = +o.z.toFixed(4)
    applyObjectTransform() // writes the holder's -pivot offset; the object lands back on base
    return
  }
  const q = g.quaternion.clone()
  const s = g.scale.x
  objScale.value = s
  const e = new THREE.Euler().setFromQuaternion(q, 'XYZ')
  objRot.x = +THREE.MathUtils.radToDeg(e.x).toFixed(2)
  objRot.y = +THREE.MathUtils.radToDeg(e.y).toFixed(2)
  objRot.z = +THREE.MathUtils.radToDeg(e.z).toFixed(2)
  // The group sits on the pivot, so Pos is simply how far the pivot has been moved.
  objPos.x = +(g.position.x - pivotP.x).toFixed(4)
  objPos.y = +(g.position.y - pivotP.y).toFixed(4)
  objPos.z = +(g.position.z - pivotP.z).toFixed(4)
  contactDirty = true
}

/** Re-selecting the active mode turns the gizmo OFF. That toggle is the only way to dismiss it
 *  now that Q switches space, so it has to behave identically from a button and from a key —
 *  which is why it lives here instead of being written out at each of the seven call sites. */
function toggleGizmoMode(m: 'translate' | 'rotate' | 'scale') {
  setGizmoMode(gizmoMode.value === m ? 'off' : m)
}

function setGizmoSpace(s: 'world' | 'local') {
  gizmoSpace.value = s
  transformControls?.setSpace(s)
}
function toggleGizmoSpace() { setGizmoSpace(gizmoSpace.value === 'world' ? 'local' : 'world') }

function setGizmoMode(m: 'off' | 'translate' | 'rotate' | 'scale') {
  if (m !== 'off' && maskPaint.value) toggleMaskPaint()
  if (m !== 'off' && pinMode.value) togglePins() // the left button can only belong to one of them
  gizmoMode.value = m
  gizmoLightId.value = null // switching to the object (or off) releases any light/target
  gizmoTargetId.value = null
  pivotEdit.value = false // this re-attaches below; no setPivotEdit round-trip needed
  if (!transformControls || !gizmoHelper) return
  // While the crop is on, W/E/R belong to the box: it is what you are shaping, and reaching for
  // the object's own transform in the middle of framing a crop is never what you meant.
  const target = cropOn.value && cropBoxObj ? cropBoxObj : pivotGroup
  if (m === 'off' || !target) {
    transformControls.detach()
    transformControls.enabled = false
    gizmoHelper.removeFromParent() // out of the scene so its updateMatrixWorld can't run unattached
  } else {
    transformControls.attach(target)
    transformControls.setMode(m)
    transformControls.enabled = true
    gizmoHelper.visible = true
    if (!gizmoHelper.parent) scene.add(gizmoHelper)
  }
}

/** Re-point an already-open gizmo after the crop is switched on or off, so it never stays
 *  latched to an object the toolbar no longer says it is editing. */
function syncGizmoTarget() {
  if (gizmoMode.value !== 'off') setGizmoMode(gizmoMode.value)
}

// ── Extra lights rig ─────────────────────────────────────────────────────────
function initExtraLights() {
  extraLightsGroup = new THREE.Group()
  scene.add(extraLightsGroup)
}

/** Build the RectAreaLight + helper + aim-target proxy for a cfg and register them. */
function makeLightObjects(cfg: LightCfg) {
  if (!extraLightsGroup) return
  if (!rectLibReady) { RectAreaLightUniformsLib.init(); rectLibReady = true }
  const light = new THREE.RectAreaLight(cfg.color, cfg.intensity, cfg.size, cfg.size)
  const helper = new RectAreaLightHelper(light)
  light.add(helper) // the RectAreaLightHelper must be a child of the light it visualises
  const target = new THREE.Object3D() // RectAreaLight has no target; a proxy the gizmo can grab
  extraLightsGroup.add(target)
  light.name = `nkdLight${cfg.id}`
  extraLightsGroup.add(light)
  lightObjs.set(cfg.id, { light, helper, target })
  applyLightCfg(cfg)
}

/** Push a cfg onto its live objects. The RectAreaLight gives the soft LTC fill; since three's
 *  area lights can't cast, a paired spot caster provides the (soft) shadow when Shadow is on. */
function applyLightCfg(cfg: LightCfg) {
  const e = lightObjs.get(cfg.id)
  if (!e) return
  const l = e.light as any
  l.position.set(cfg.x, cfg.y, cfg.z)
  l.color.set(cfg.color)
  l.intensity = cfg.intensity
  // Aim at the user's target. If the target coincides with the light position the direction is
  // zero-length (NaN), so aim straight down instead until one of them is moved.
  const degenerate = cfg.x === cfg.tx && cfg.y === cfg.ty && cfg.z === cfg.tz
  const aimX = degenerate ? cfg.x : cfg.tx
  const aimY = degenerate ? cfg.y - 1 : cfg.ty
  const aimZ = degenerate ? cfg.z : cfg.tz
  // Keep the target proxy on the real target coords so the gizmo grabs it in the right place.
  if (e.target) { e.target.position.set(cfg.tx, cfg.ty, cfg.tz); e.target.updateMatrixWorld() }
  l.width = Math.max(cfg.size, 0.1)
  l.height = Math.max(cfg.size, 0.1)
  l.lookAt(aimX, aimY, aimZ)
  // Paired spot caster for the shadow. Size scales the softness (radius ×2.5 so it reads).
  if (cfg.shadow && !e.caster) {
    const c = new THREE.SpotLight(cfg.color, cfg.intensity)
    c.penumbra = 0.5
    c.angle = 1.2 // wide enough to cover the object at the origin
    c.castShadow = true
    c.shadow.mapSize.set(1024, 1024)
    c.shadow.bias = -0.001
    c.shadow.blurSamples = 25
    extraLightsGroup!.add(c)
    extraLightsGroup!.add(c.target)
    e.caster = c
  } else if (!cfg.shadow && e.caster) {
    e.caster.removeFromParent()
    e.caster.target.removeFromParent()
    e.caster.dispose()
    e.caster = undefined
  }
  if (e.caster) {
    e.caster.position.set(cfg.x, cfg.y, cfg.z)
    e.caster.color.set(cfg.color)
    e.caster.intensity = cfg.intensity
    e.caster.shadow.radius = cfg.size * 2.5
    e.caster.target.position.set(aimX, aimY, aimZ)
    e.caster.target.updateMatrixWorld()
  }
  if ((e.helper as any)?.update) (e.helper as any).update()
}

function selectLight(id: number) {
  selectedLightId.value = selectedLightId.value === id ? null : id
}

function addLight() {
  // Born at the origin — centred in frame and right under the gizmo, so it can be grabbed
  // and dragged out into the scene. It aims down until moved off the origin.
  const cfg: LightCfg = {
    id: lightSeq++, x: 0, y: 0, z: 0, tx: 0, ty: 0, tz: 0, color: '#ffffff',
    intensity: 8, size: 3, shadow: true,
  }
  lights.push(cfg)
  makeLightObjects(cfg)
  selectedLightId.value = cfg.id
}

function removeLight(id: number) {
  const e = lightObjs.get(id)
  if (e) {
    const l = e.light as any
    e.helper?.removeFromParent?.()
    e.target?.removeFromParent?.()
    l.target?.removeFromParent?.()
    l.removeFromParent?.()
    l.dispose?.()
    if (e.caster) { e.caster.target.removeFromParent(); e.caster.removeFromParent(); e.caster.dispose() }
    lightObjs.delete(id)
  }
  const idx = lights.findIndex((c) => c.id === id)
  if (idx >= 0) lights.splice(idx, 1)
  if (gizmoLightId.value === id || gizmoTargetId.value === id) setGizmoMode('off')
  if (selectedLightId.value === id) selectedLightId.value = null
}

/** Attach the translate gizmo to a light so it can be dragged in the viewport. */
function gizmoLight(id: number) {
  const e = lightObjs.get(id)
  if (!transformControls || !gizmoHelper || !e) return
  if (gizmoLightId.value === id) { setGizmoMode('off'); return } // toggle off
  transformControls.attach(e.light)
  transformControls.setMode('translate')
  transformControls.enabled = true
  gizmoHelper.visible = true
  if (!gizmoHelper.parent) scene.add(gizmoHelper)
  gizmoMode.value = 'off' // the object-gizmo buttons are not the active target now
  gizmoTargetId.value = null
  gizmoLightId.value = id
  pivotEdit.value = false // the gizmo is the light's now — Alt must not steal it back
}

/** Attach the translate gizmo to a light's aim target (spot/area). */
function gizmoLightTarget(id: number) {
  const e = lightObjs.get(id)
  if (!transformControls || !gizmoHelper || !e?.target) return
  if (gizmoTargetId.value === id) { setGizmoMode('off'); return } // toggle off
  transformControls.attach(e.target)
  transformControls.setMode('translate')
  transformControls.enabled = true
  gizmoHelper.visible = true
  if (!gizmoHelper.parent) scene.add(gizmoHelper)
  gizmoMode.value = 'off'
  gizmoLightId.value = null
  gizmoTargetId.value = id
  pivotEdit.value = false
}

/** Give every mesh of the model a `nkdMask` attribute and a tinted twin that shows it.
 *  The twins share the geometry and live at the scene root, matrices copied each frame,
 *  so Unbake/Smooth/auto-normals, which walk the model swapping materials, never see them. */
function ensureMaskAttributes() {
  if (!model || modelIsSplat) return
  if (!maskOverlay) { maskOverlay = new THREE.Group(); maskOverlay.name = 'NKDMaskOverlay'; scene.add(maskOverlay) }
  model.traverse((child) => {
    if (!(child instanceof THREE.Mesh) || !child.geometry || maskPairs.some((q) => q.src === child)) return
    const g = child.geometry as THREE.BufferGeometry
    if (!g.getAttribute('nkdMask')) {
      const n = g.getAttribute('position').count
      g.setAttribute('nkdMask', new THREE.BufferAttribute(new Float32Array(n), 1))
    }
    const tint = new THREE.Mesh(g, maskTintMat)
    tint.matrixAutoUpdate = false
    tint.renderOrder = 998
    tint.frustumCulled = false
    maskOverlay!.add(tint)
    maskPairs.push({ src: child, tint })
  })
}
function syncMaskOverlay() {
  for (const { src, tint } of maskPairs) tint.matrix.copy(src.matrixWorld)
}
function disposeMaskOverlay() {
  if (maskOverlay) { maskOverlay.removeFromParent(); maskOverlay = null }
  resetPaintHistory()
  maskPairs = []
  maskHasPaint.value = false
}
function resetPaintHistory() {
  stroke = null
  sizing = null
  undoMask.length = redoMask.length = 0
}

// One byte per vertex preserves imported greys. Bound history even on dense meshes.
function snapshotMask() {
  const attrs = maskPairs.map(({ src }) => src.geometry.getAttribute('nkdMask'))
  const bytes = new Uint8Array(attrs.reduce((total, a) => total + a.count, 0))
  let k = 0
  for (const a of attrs) for (let i = 0; i < a.count; i++) bytes[k++] = Math.round(a.array[i] * 255)
  return bytes
}
function rememberMask(before: Uint8Array) {
  redoMask.length = 0
  undoMask.push(before)
  while (undoMask.length > 40 || undoMask.length * before.length > 32 * 1024 * 1024) undoMask.shift()
}
function restoreMask(from: Uint8Array[], to: Uint8Array[]) {
  if (stroke || !from.length) return
  const bytes = from.pop()!
  to.push(snapshotMask())
  let k = 0
  for (const { src } of maskPairs) {
    const a = src.geometry.getAttribute('nkdMask')
    for (let i = 0; i < a.count; i++) a.array[i] = bytes[k++] / 255
    a.needsUpdate = true
  }
  maskHasPaint.value = bytes.some(v => v > 0)
  notifyStateChanged()
  wake()
}
function clearMask() {
  rememberMask(snapshotMask())
  for (const { src } of maskPairs) {
    const a = (src.geometry as THREE.BufferGeometry).getAttribute('nkdMask') as THREE.BufferAttribute
    ;(a.array as Float32Array).fill(0); a.needsUpdate = true
  }
  maskHasPaint.value = false
  notifyStateChanged()
}
function toggleMaskPaint() {
  endStroke()
  sizing = null
  erasing.value = false
  if (!maskPaint.value && pinMode.value) togglePins()
  maskPaint.value = !maskPaint.value
  maskTintMat.uniforms.uPaint.value = maskPaint.value ? 1.0 : 0.0
  if (maskPaint.value) { ensureMaskAttributes(); setGizmoMode('off') }
  else if (brushRing) brushRing.visible = false
  applyBrushControls()
}
/** In paint and pin mode the left button is taken, so the camera moves with the right one. */
function applyBrushControls() {
  if (!controls) return
  controls.mouseButtons = maskPaint.value || pinMode.value
    ? { LEFT: -1 as any, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.ROTATE }
    : { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.PAN }
}
/** Pointer position in viewport CSS pixels, LiteGraph's canvas zoom undone. */
function brushPoint(e: PointerEvent) {
  const el = host.value!
  const rect = el.getBoundingClientRect()
  const c = unzoomedClient(rect, el.offsetWidth, e.clientX, e.clientY)
  return { x: c.clientX - rect.left, y: c.clientY - rect.top, w: el.offsetWidth, h: el.offsetHeight }
}
/** Project every vertex to viewport pixels, once per camera/model pose. Each brush
 *  move is then a distance test over typed arrays, fast even at 700k vertices, with no
 *  raycast against the triangle soup at all. */
function ensureProjection(w: number, h: number) {
  if (!model || !host.value) return null
  ensureMaskAttributes()
  camera.updateMatrixWorld(true)
  model.updateMatrixWorld(true)
  const key = `${w}x${h}|${camera.matrixWorldInverse.elements.join(',')}|${camera.projectionMatrix.elements.join(',')}|${model.matrixWorld.elements.join(',')}`
  if (proj && proj.key === key) return proj
  const view = camera.matrixWorldInverse, projM = camera.projectionMatrix
  const camPos = camera.position
  const meshes = maskPairs.map(({ src }) => {
    const g = src.geometry as THREE.BufferGeometry
    const pos = g.getAttribute('position'), nrm = g.getAttribute('normal')
    const n = pos.count
    const sx = new Float32Array(n), sy = new Float32Array(n), z = new Float32Array(n), ok = new Uint8Array(n)
    const mv = new THREE.Matrix4().multiplyMatrices(view, src.matrixWorld)
    const mvp = new THREE.Matrix4().multiplyMatrices(projM, mv)
    const nm = new THREE.Matrix3().getNormalMatrix(src.matrixWorld)
    const M = mvp.elements, V = mv.elements, W = src.matrixWorld.elements, N = nm.elements
    for (let i = 0; i < n; i++) {
      const x = pos.getX(i), y = pos.getY(i), zz = pos.getZ(i)
      const cw = M[3] * x + M[7] * y + M[11] * zz + M[15]
      const cx = (M[0] * x + M[4] * y + M[8] * zz + M[12]) / cw
      const cy = (M[1] * x + M[5] * y + M[9] * zz + M[13]) / cw
      sx[i] = (cx + 1) * 0.5 * w
      sy[i] = (1 - cy) * 0.5 * h
      z[i] = -(V[2] * x + V[6] * y + V[10] * zz + V[14])
      // facing: world normal against the direction to the camera
      const wx = W[0] * x + W[4] * y + W[8] * zz + W[12]
      const wy = W[1] * x + W[5] * y + W[9] * zz + W[13]
      const wz = W[2] * x + W[6] * y + W[10] * zz + W[14]
      let f = 1
      if (nrm) {
        const nx0 = nrm.getX(i), ny0 = nrm.getY(i), nz0 = nrm.getZ(i)
        const nx = N[0] * nx0 + N[3] * ny0 + N[6] * nz0
        const ny = N[1] * nx0 + N[4] * ny0 + N[7] * nz0
        const nz = N[2] * nx0 + N[5] * ny0 + N[8] * nz0
        f = nx * (camPos.x - wx) + ny * (camPos.y - wy) + nz * (camPos.z - wz) > 0 ? 1 : 0
      }
      ok[i] = cw > 0 && f ? 1 : 0
    }
    return { attr: g.getAttribute('nkdMask') as THREE.BufferAttribute, sx, sy, z, ok }
  })
  proj = { key, meshes, tanHalf: Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)), width: w, height: h }
  return proj
}
/** Nearest surface depth under a viewport point, or null off the model. */
function surfaceDepth(x: number, y: number, core2: number) {
  if (!proj) return null
  let hitZ = Infinity
  for (const m of proj.meshes) {
    for (let i = 0; i < m.z.length; i++) {
      if (!m.ok[i]) continue
      const dx = m.sx[i] - x, dy = m.sy[i] - y
      if (dx * dx + dy * dy <= core2 && m.z[i] < hitZ) hitZ = m.z[i]
    }
  }
  return isFinite(hitZ) ? hitZ : null
}
function worldRadiusAt(hitZ: number) {
  return brushRadius.value * (2 * hitZ * proj!.tanHalf) / proj!.height
}
/** Place the dotted ring on the surface under the cursor, or hide it. */
function updateBrushRing(e: PointerEvent) {
  if (!maskPaint.value || !host.value) { if (brushRing) brushRing.visible = false; return }
  const { x, y, w, h } = brushPoint(e)
  if (!ensureProjection(w, h)) return
  const r = brushRadius.value
  const hitZ = surfaceDepth(x, y, (r / 3) * (r / 3))
  if (!brushRing) {
    const pts: THREE.Vector3[] = []
    for (let i = 0; i < 64; i++) pts.push(new THREE.Vector3(Math.cos(i / 64 * Math.PI * 2), Math.sin(i / 64 * Math.PI * 2), 0))
    const geo = new THREE.BufferGeometry().setFromPoints(pts)
    brushRing = new THREE.LineLoop(geo, new THREE.LineDashedMaterial({
      color: 0xffffff, dashSize: 0.09, gapSize: 0.07, depthTest: false, transparent: true, opacity: 0.9,
    }))
    brushRing.computeLineDistances()
    brushRing.renderOrder = 1000
    brushRing.name = 'NKDBrushRing'
    scene.add(brushRing)
  }
  if (hitZ === null) { brushRing.visible = false; return }
  // The point on the cursor's ray at that view depth.
  const ndc = new THREE.Vector3((x / w) * 2 - 1, 1 - (y / h) * 2, 0.5).unproject(camera)
  const dir = ndc.sub(camera.position).normalize()
  const fwd = camera.getWorldDirection(new THREE.Vector3())
  const t = hitZ / Math.max(dir.dot(fwd), 1e-6)
  brushRing.position.copy(camera.position).addScaledVector(dir, t)
  brushRing.quaternion.copy(camera.quaternion)          // billboard: the circle you see is the radius you set
  const wr = worldRadiusAt(hitZ)
  brushRing.scale.setScalar(wr)
  brushRing.visible = true
}
function beginStroke(e: PointerEvent) {
  const { w, h } = brushPoint(e)
  if (!ensureProjection(w, h)) return
  stroke = { erase: erasing.value || e.altKey, before: snapshotMask(), changed: false }
  dabAt(e)
}
/** Sphere brush: the vertices inside the screen circle that are also within the sphere
 *  around the nearest surface point under it, so the paint does not go through the
 *  model. The sphere radius is the circle radius carried to that depth. */
function dabAt(e: PointerEvent) {
  if (!stroke || !proj) return
  const { x, y } = brushPoint(e)
  const r = brushRadius.value, r2 = r * r
  const hitZ = surfaceDepth(x, y, (r / 3) * (r / 3))
  if (hitZ === null) return
  const zMax = hitZ + worldRadiusAt(hitZ)
  const value = stroke.erase ? 0 : 1
  let touched = false
  for (const m of proj.meshes) {
    const arr = m.attr.array as Float32Array
    for (let i = 0; i < m.z.length; i++) {
      if (!m.ok[i] || m.z[i] > zMax) continue
      const dx = m.sx[i] - x, dy = m.sy[i] - y
      if (dx * dx + dy * dy > r2) continue
      if (arr[i] !== value) { arr[i] = value; touched = true }
    }
    if (touched) m.attr.needsUpdate = true
  }
  if (touched) {
    stroke.changed = true
    if (value) maskHasPaint.value = true
    else maskHasPaint.value = maskPairs.some(({ src }) => {
      const a = (src.geometry as THREE.BufferGeometry).getAttribute('nkdMask').array as Float32Array
      for (let i = 0; i < a.length; i++) if (a[i] > 0) return true
      return false
    })
  }
}
/** A brush stroke changes what this node will export, but it is not a graph edit the
 *  frontend can see: nothing marks the workflow modified, so its session draft keeps
 *  the state from BEFORE the stroke and a restart restores a model with no mask.
 *  Measured: after a real stroke the serialised state carried the mask and the draft
 *  did not, until checkState() ran. The host relays this to the change tracker. */
function notifyStateChanged() {
  host.value?.dispatchEvent(new CustomEvent('nkd-state-changed', { bubbles: true }))
}
function endStroke() {
  if (!stroke) return
  const { before, changed } = stroke
  stroke = null
  if (!changed) return
  rememberMask(before)
  notifyStateChanged()
}
function togglePins() {
  pinMode.value = !pinMode.value
  pinDrag = null
  if (pinMode.value) {
    if (maskPaint.value) toggleMaskPaint()
    setGizmoMode('off')
    if (orthoView.value) setOrthoView(false) // the solve is a perspective camera
    if (camLocked.value) toggleCamLock() // pins are asking to move it: the lock guards against accidents
    status.value = ''
  }
  applyBrushControls()
  drawPins()
}
function clearPins() {
  pins.value = []
  drawPins()
  notifyStateChanged()
}
/** Pins live in model space, so a model moved in the Object panel takes them along. */
function pinWorld(pin: CamPin) {
  return new THREE.Vector3(...pin.p).applyMatrix4(model!.matrixWorld)
}
function pinAt(x: number, y: number, w: number, h: number) {
  return pins.value.find((p) => Math.hypot((p.t[0] + 1) / 2 * w - x, (1 - p.t[1]) / 2 * h - y) <= PIN_GRAB)
}
/** The visible vertex nearest the pointer, in model space. Depth-gated so a click on the front
 *  of the object cannot land on the back of it just because that vertex is closer on screen. */
function pickVertex(x: number, y: number, w: number, h: number): [number, number, number] | null {
  if (modelIsSplat) return pickSplat(x, y, w, h)
  if (!ensureProjection(w, h) || !proj) return null
  const hitZ = surfaceDepth(x, y, PIN_GRAB * PIN_GRAB)
  if (hitZ == null) return null
  const slack = PIN_GRAB * 2 * hitZ * proj.tanHalf / proj.height
  let best = PIN_GRAB * PIN_GRAB, mesh = -1, index = -1
  proj.meshes.forEach((m, k) => {
    for (let i = 0; i < m.z.length; i++) {
      if (!m.ok[i] || m.z[i] > hitZ + slack) continue
      const d = (m.sx[i] - x) ** 2 + (m.sy[i] - y) ** 2
      if (d <= best) { best = d; mesh = k; index = i }
    }
  })
  if (mesh < 0) return null
  const src = maskPairs[mesh].src
  const v = new THREE.Vector3().fromBufferAttribute((src.geometry as THREE.BufferGeometry).getAttribute('position') as THREE.BufferAttribute, index)
  v.applyMatrix4(src.matrixWorld).applyMatrix4(new THREE.Matrix4().copy(model!.matrixWorld).invert())
  return [v.x, v.y, v.z]
}
/** Same pick on a splat: there are no vertices, but the gaussian centres are points on the
 *  subject just the same. Faint ones are skipped so a pin cannot land on haze. */
function pickSplat(x: number, y: number, w: number, h: number): [number, number, number] | null {
  const m = model!
  if (!splatPoints) {
    const sm: any = m.children.find((c: any) => typeof c.forEachSplat === 'function')
    if (!sm) return null
    sm.updateMatrix()
    const out: number[] = []
    const v = new THREE.Vector3()
    sm.forEachSplat((_i: number, center: THREE.Vector3, _s: unknown, _q: unknown, opacity: number) => {
      if (opacity < 0.1) return
      v.copy(center).applyMatrix4(sm.matrix)
      out.push(v.x, v.y, v.z)
    })
    splatPoints = new Float32Array(out)
  }
  camera.updateMatrixWorld(true)
  m.updateMatrixWorld(true)
  const M = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).multiply(m.matrixWorld).elements
  const near: { i: number; z: number; d: number }[] = []
  for (let i = 0; i < splatPoints.length; i += 3) {
    const px = splatPoints[i], py = splatPoints[i + 1], pz = splatPoints[i + 2]
    const cw = M[3] * px + M[7] * py + M[11] * pz + M[15]
    if (cw <= 0) continue
    const sx = ((M[0] * px + M[4] * py + M[8] * pz + M[12]) / cw + 1) / 2 * w
    const sy = (1 - (M[1] * px + M[5] * py + M[9] * pz + M[13]) / cw) / 2 * h
    const d = (sx - x) ** 2 + (sy - y) ** 2
    if (d <= PIN_GRAB * PIN_GRAB) near.push({ i, z: cw, d })
  }
  if (!near.length) return null
  const front = Math.min(...near.map((c) => c.z))
  const slack = PIN_GRAB * 2 * front * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) / h
  const best = near.filter((c) => c.z <= front + slack).sort((a, b) => a.d - b.d)[0]
  return [splatPoints[best.i], splatPoints[best.i + 1], splatPoints[best.i + 2]]
}
function onPinDown(e: PointerEvent): boolean {
  if (!pinMode.value || !model || (e.button !== 0 && e.button !== 2)) return false
  const { x, y, w, h } = brushPoint(e)
  const hit = pinAt(x, y, w, h)
  if (e.button === 2) { // right on a pin deletes it; anywhere else it still orbits
    if (!hit) return false
    pins.value = pins.value.filter((p) => p !== hit)
    drawPins()
    notifyStateChanged()
    return true
  }
  let pin = hit
  if (!pin) {
    const p = pickVertex(x, y, w, h)
    if (!p) { status.value = 'Click on the model to place a pin'; return true }
    pins.value.push({ p, t: [(x / w) * 2 - 1, 1 - (y / h) * 2] })
    pin = pins.value[pins.value.length - 1]
  }
  pinDrag = { pin, x, y }
  drawPins()
  return true
}
function onPinMove(e: PointerEvent): boolean {
  if (!pinDrag) return false
  const { x, y, w, h } = brushPoint(e)
  // Incremental, so Shift can come and go mid-drag without the pin jumping to the pointer.
  const k = e.shiftKey ? 0.1 : 1
  pinDrag.pin.t[0] += (x - pinDrag.x) * k * 2 / w
  pinDrag.pin.t[1] -= (y - pinDrag.y) * k * 2 / h
  pinDrag.x = x
  pinDrag.y = y
  solvePinCamera()
  return true
}
function onPinUp(): boolean {
  if (!pinDrag) return false
  pinDrag = null
  notifyStateChanged()
  return true
}
/** Move the camera to the pins. It goes back through applyCameraInfo, the path a solved fSpy
 *  camera takes, which is what carries the roll past the lookAt() in controls.update(). */
function solvePinCamera() {
  if (!model || !pins.value.length) return
  if (camLocked.value) { status.value = 'Camera is locked — unlock to solve'; return }
  camera.updateMatrixWorld(true)
  model.updateMatrixWorld(true)
  const world = pins.value.map(pinWorld)
  const fwd = camera.getWorldDirection(new THREE.Vector3())
  const depth = Math.max(1e-3, Math.abs(world.reduce((a, v) => a + v.clone().sub(camera.position).dot(fwd), 0) / world.length))
  const tanHalf = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) / camera.zoom
  const { cam, rms } = solvePins(
    { pos: { x: camera.position.x, y: camera.position.y, z: camera.position.z }, quat: camera.quaternion.toArray() as Quat, tanHalf },
    world.map((v, i) => ({ world: { x: v.x, y: v.y, z: v.z }, ndc: pins.value[i].t })),
    { aspect: camera.aspect, solveLens: pinLens.value && pins.value.length >= PIN_MIN_FOR_LENS, scale: depth },
  )
  const quaternion = new THREE.Quaternion(...cam.quat)
  // On the view axis, or the orbit's lookAt() would turn the camera off what was just solved.
  const target = new THREE.Vector3(0, 0, -1).applyQuaternion(quaternion).multiplyScalar(depth)
    .add(new THREE.Vector3(cam.pos.x, cam.pos.y, cam.pos.z))
  applyCameraInfo({
    position: cam.pos,
    quaternion: { x: quaternion.x, y: quaternion.y, z: quaternion.z, w: quaternion.w },
    fov: THREE.MathUtils.radToDeg(2 * Math.atan(cam.tanHalf * camera.zoom)),
    target,
  })
  status.value = isFinite(rms) ? `Pin error ${(rms * (host.value?.offsetHeight ?? 0) / 2).toFixed(1)} px` : ''
  drawPins()
}
/** Pins go on their own 2D layer: nothing to hide from the exports, which never see it. A ring
 *  marks the target; where the model point really lands gets a dot and a line when they differ. */
function drawPins() {
  const cv = pinCanvas.value, el = host.value
  if (!cv || !el) return
  const w = el.offsetWidth, h = el.offsetHeight
  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
    cv.width = Math.round(w * dpr)
    cv.height = Math.round(h * dpr)
  }
  const ctx = cv.getContext('2d')!
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, w, h)
  if (!pinMode.value || !model) return
  camera.updateMatrixWorld(true)
  model.updateMatrixWorld(true)
  for (const pin of pins.value) {
    const tx = (pin.t[0] + 1) / 2 * w, ty = (1 - pin.t[1]) / 2 * h
    const a = pinWorld(pin).project(camera)
    const ax = (a.x + 1) / 2 * w, ay = (1 - a.y) / 2 * h
    ctx.strokeStyle = ctx.fillStyle = '#ffb020'
    ctx.lineWidth = 1.5
    if (Math.hypot(ax - tx, ay - ty) > 1.5) {
      ctx.beginPath(); ctx.moveTo(tx, ty); ctx.lineTo(ax, ay); ctx.stroke()
      ctx.beginPath(); ctx.arc(ax, ay, 2, 0, Math.PI * 2); ctx.fill()
    }
    ctx.beginPath(); ctx.arc(tx, ty, 6, 0, Math.PI * 2); ctx.stroke()
    ctx.beginPath(); ctx.arc(tx, ty, 1.5, 0, Math.PI * 2); ctx.fill()
  }
}
function onBrushDown(e: PointerEvent) {
  if (onPinDown(e)) {
    e.stopPropagation(); e.preventDefault()
    try { (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId) } catch { /* no live pointer */ }
    return
  }
  // The crop grips get first refusal: this listener is in the CAPTURE phase on the viewport, so
  // stopping here is what keeps OrbitControls and TransformControls (both bubbling, on the
  // canvas below) from claiming a drag that was meant for a face.
  if (onCropDown(e)) { e.stopPropagation(); e.preventDefault(); return }
  if (!maskPaint.value) return
  if (e.button !== 0 && !(e.button === 2 && e.altKey)) return   // right button orbits
  e.stopPropagation(); e.preventDefault()
  // Capture keeps the stroke alive when the pointer leaves the canvas. A synthetic
  // event has no real pointer to capture and throws; the stroke must not die with it.
  try { (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId) } catch { /* no live pointer */ }
  if (e.button === 2) sizing = { x: brushPoint(e).x, size: brushSize.value }
  else beginStroke(e)
}
function onBrushMove(e: PointerEvent) {
  if (onPinMove(e)) { e.stopPropagation(); return }
  if (onCropMove(e)) { e.stopPropagation(); return }
  if (sizing) {
    e.stopPropagation()
    brushSize.value = Math.max(1, Math.min(400, Math.round(sizing.size + brushPoint(e).x - sizing.x)))
  }
  if (stroke) { e.stopPropagation(); dabAt(e) }
  updateBrushRing(e)
}
function onBrushUp(e: PointerEvent) {
  if (onPinUp()) { e.stopPropagation(); return }
  if (onCropUp()) { e.stopPropagation(); return }
  if (sizing) { sizing = null; e.stopPropagation() }
  if (stroke) { e.stopPropagation(); endStroke() }
}
/** The per-vertex mask as an image: one grey pixel per vertex, 1024 to a row. It rides
 *  to the backend like the captures do, and the bake reads it back by vertex count. */
function packMask3d(): { data: string; count: number } | null {
  if (!maskHasPaint.value || !maskPairs.length) return null
  const arrays = maskPairs.map(({ src }) => (src.geometry as THREE.BufferGeometry).getAttribute('nkdMask').array as Float32Array)
  const count = arrays.reduce((a, b) => a + b.length, 0)
  const W = 1024, H = Math.ceil(count / W)
  const cv = document.createElement('canvas'); cv.width = W; cv.height = H
  const ctx = cv.getContext('2d')!
  const img = ctx.createImageData(W, H)
  let k = 0
  for (const a of arrays) for (let i = 0; i < a.length; i++, k++) {
    const v = Math.round(a[i] * 255); const o = k * 4
    img.data[o] = v; img.data[o + 1] = v; img.data[o + 2] = v; img.data[o + 3] = 255
  }
  ctx.putImageData(img, 0, 0)
  return { data: cv.toDataURL('image/png'), count }
}

/** Put a mask painted in another viewer onto this model's vertices: the packed grey
 *  image, one pixel per vertex, read back in traversal order. Replaces what was here,
 *  which is the point of wiring it; painting on top of it still works. */
async function applyMask3d(ref: { filename: string; type: string; subfolder: string; count: number } | null) {
  if (!ref || !model || modelIsSplat) return
  ensureMaskAttributes()
  if (!maskPairs.length) return
  const arrays = maskPairs.map(({ src }) => (src.geometry as THREE.BufferGeometry).getAttribute('nkdMask').array as Float32Array)
  const total = arrays.reduce((a, b) => a + b.length, 0)
  if (total !== ref.count) {
    console.warn(`[NKD Preview 3D] mask3d has ${ref.count} vertices, this model has ${total}: ignored`)
    return
  }
  const bmp = await createImageBitmap(await (await fetch(viewUrl(ref))).blob())
  const cv = document.createElement('canvas'); cv.width = bmp.width; cv.height = bmp.height
  const ctx = cv.getContext('2d')!
  ctx.drawImage(bmp, 0, 0)
  const px = ctx.getImageData(0, 0, bmp.width, bmp.height).data
  resetPaintHistory()
  let k = 0, any = false
  for (const a of arrays) {
    for (let i = 0; i < a.length; i++, k++) { a[i] = px[k * 4] / 255; if (a[i] > 0) any = true }
  }
  for (const { src } of maskPairs) ((src.geometry as THREE.BufferGeometry).getAttribute('nkdMask') as THREE.BufferAttribute).needsUpdate = true
  maskHasPaint.value = any
}

/** The mask as it goes into the workflow file: see mask_codec.ts. */
function encodeMask3d(): MaskBlob | null {
  if (!maskHasPaint.value || !maskPairs.length) return null
  return encodeMaskBits(maskPairs.map(({ src }) => (src.geometry as THREE.BufferGeometry).getAttribute('nkdMask').array as Float32Array))
}
/** Put a workflow-saved mask on the model, if it is the model it was painted on. */
function applyPendingMask3d() {
  if (!pendingMask3d || !model || modelIsSplat) return
  ensureMaskAttributes()
  const arrays = maskPairs.map(({ src }) => (src.geometry as THREE.BufferGeometry).getAttribute('nkdMask').array as Float32Array)
  const total = arrays.reduce((a, b) => a + b.length, 0)
  if (total !== pendingMask3d.count) return       // another model: keep waiting, it may still come
  const bits = decodeMaskBits(pendingMask3d)
  if (!bits) { pendingMask3d = null; return }
  resetPaintHistory()
  let k = 0, any = false
  for (const a of arrays) for (let i = 0; i < a.length; i++, k++) { a[i] = bits[k]; if (a[i]) any = true }
  for (const { src } of maskPairs) ((src.geometry as THREE.BufferGeometry).getAttribute('nkdMask') as THREE.BufferAttribute).needsUpdate = true
  maskHasPaint.value = any
  pendingMask3d = null
}

/** Rebuild the mirror guide for the current model and axis. A child of `model`, so it
 *  inherits the Load3D placement and the pivot transform for free; the box is measured
 *  in the model's OWN space for the same reason (world matrices would fold the placement
 *  in twice). Drawn without depth test so it reads through the surface. */
function buildMirrorGuide() {
  if (mirrorLine) { mirrorLine.removeFromParent(); mirrorLine.geometry.dispose(); mirrorLine = null }
  const axis = mirrorGuide.value
  if (axis === 'none' || !model || modelIsSplat) return
  const inv = new THREE.Matrix4().copy(model.matrixWorld).invert()
  const box = new THREE.Box3()
  const tmp = new THREE.Box3()
  model.updateMatrixWorld(true)
  model.traverse((child) => {
    if (!(child instanceof THREE.Mesh) || !child.geometry) return
    if (!child.geometry.boundingBox) child.geometry.computeBoundingBox()
    const rel = new THREE.Matrix4().multiplyMatrices(inv, child.matrixWorld)
    tmp.copy(child.geometry.boundingBox!).applyMatrix4(rel)
    box.union(tmp)
  })
  if (box.isEmpty()) return
  // The rectangle: the plane axis = 0 clipped to the box on the other two axes.
  const a = { X: 0, Y: 1, Z: 2 }[axis]
  const [u, v] = [0, 1, 2].filter((i) => i !== a)
  const lo = [box.min.x, box.min.y, box.min.z], hi = [box.max.x, box.max.y, box.max.z]
  const corner = (cu: number, cv: number) => { const c = [0, 0, 0]; c[a] = 0; c[u] = cu; c[v] = cv; return new THREE.Vector3(c[0], c[1], c[2]) }
  const pts = [corner(lo[u], lo[v]), corner(hi[u], lo[v]), corner(hi[u], hi[v]), corner(lo[u], hi[v])]
  const geo = new THREE.BufferGeometry().setFromPoints(pts)
  const size = Math.max(hi[u] - lo[u], hi[v] - lo[v], 1e-3)
  const mat = new THREE.LineDashedMaterial({
    color: 0x4ab4ff, dashSize: size * 0.012, gapSize: size * 0.012, depthTest: false, transparent: true, opacity: 0.9,
  })
  mirrorLine = new THREE.LineLoop(geo, mat)
  mirrorLine.computeLineDistances()
  mirrorLine.renderOrder = 999
  mirrorLine.name = 'NKDMirrorGuide'
  mirrorLine.visible = helpersVisible()
  model.add(mirrorLine)
}
function setMirrorGuide(axis: MirrorAxis) {
  mirrorGuide.value = mirrorGuide.value === axis ? 'none' : axis
  buildMirrorGuide()
  notifyStateChanged()   // serialised state, not a graph edit: same persistence gap as the brush
}

// ── Crop volume ───────────────────────────────────────────────────────────

/** The content's own box in MODEL-local space — the frame the crop box lives in.
 *
 *  NOT localBox(): that one measures in pivotGroup space (the frame pivotP lives in), so its
 *  numbers would mean something different from a box hanging off `model`. One frame for the
 *  box, the wireframe, the grips, the planes and the sdf, or they drift.
 *
 *  A splat keeps its extent inside the SplatMesh — Box3.setFromObject returns an EMPTY box for
 *  one, which is why Frame model has never worked on a splat — so Spark's own measurement is
 *  the only source, lifted back out of the OpenCV flip the mesh carries. */
function contentBox(): THREE.Box3 | null {
  if (!model) return null
  model.updateMatrixWorld(true)
  if (modelIsSplat) {
    if (!splatBox) {
      const sm: any = model.children.find((c: any) => typeof c.getBoundingBox === 'function')
      if (!sm) return null
      // Centres only: adding each gaussian's radius pads the box by the long tail of stray
      // splats, which is the very junk the crop is here to cut.
      const b: THREE.Box3 = sm.getBoundingBox(true)
      if (!b || b.isEmpty()) return null
      sm.updateMatrix()
      splatBox = b.clone().applyMatrix4(sm.matrix)
    }
    return splatBox.clone()
  }
  const inv = new THREE.Matrix4().copy(model.matrixWorld).invert()
  const box = new THREE.Box3()
  const tmp = new THREE.Box3()
  const rel = new THREE.Matrix4()
  model.traverse((child) => {
    if (!(child instanceof THREE.Mesh) || !child.geometry) return
    if (!child.geometry.boundingBox) child.geometry.computeBoundingBox()
    tmp.copy(child.geometry.boundingBox!).applyMatrix4(rel.multiplyMatrices(inv, child.matrixWorld))
    box.union(tmp)
  })
  return box.isEmpty() ? null : box
}

/** The box, its outline and its six face grips, built once and reused.
 *
 *  The grips live in the SCENE rather than under the box on purpose: the box's scale IS the
 *  half-extents, so a child grip would be stretched into an ellipsoid by a flat crop. Parked in
 *  the scene they stay round and a constant size on screen, which is what makes them grabbable
 *  at any zoom. updateCropHandles() puts them back on the faces. */
function ensureCropObjects() {
  if (cropBoxObj) return
  cropBoxObj = new THREE.Object3D()
  cropBoxObj.name = 'NKDCropBox'
  cropWire = new THREE.LineSegments(
    new THREE.EdgesGeometry(new THREE.BoxGeometry(2, 2, 2)),
    new THREE.LineBasicMaterial({ color: 0xffb020, depthTest: false, transparent: true, opacity: 0.9 })
  )
  cropWire.renderOrder = 998
  cropBoxObj.add(cropWire)
  const geo = new THREE.SphereGeometry(1, 12, 8)
  for (let axis = 0; axis < 3; axis++) {
    for (const sign of [1, -1]) {
      const m = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({
        color: 0xffb020, depthTest: false, transparent: true, opacity: 0.95,
      }))
      m.renderOrder = 999
      m.name = 'NKDCropGrip'
      m.userData.crop = { axis, sign }
      cropHandles.push(m)
      scene.add(m)
    }
  }
}

/** Rebuild everything the crop drives — outline, grips, mesh clip planes, splat sdf — from the
 *  one box transform, so they cannot disagree. Cheap: call it on every drag frame. */
function updateCrop() {
  ensureCropObjects()
  const box = cropBoxObj!
  if (model && box.parent !== model) model.add(box)
  // Half-extents can only be positive, and the gizmo's scale handles will happily drag one
  // through zero — which mirrors the box, turns every face inside out and vanishes the model.
  box.scale.set(clampHalf(box.scale.x), clampHalf(box.scale.y), clampHalf(box.scale.z))
  const shown = cropOn.value && cropHelpersOn
  box.visible = shown
  for (const h of cropHandles) h.visible = shown && !gizmoDragging
  if (!model) return
  model.updateMatrixWorld(true)
  box.updateMatrixWorld(true)
  // The faces come from crop_volume.ts (the sign convention, the part with a test); carrying
  // them into place is three's Plane.applyMatrix4, which uses the normal matrix and so stays
  // correct under rotation and non-uniform scale. The box's own matrix holds all three of
  // centre, orientation and size, which is why a rotated crop needs no extra maths here.
  unitFaces().forEach((f, i) => {
    cropPlanes[i].set(new THREE.Vector3(f.n[0], f.n[1], f.n[2]), f.c).applyMatrix4(box.matrixWorld)
  })
  updateCropHandles()
  updateSplatCrop()
}

/** Splats are not geometry three can clip: Spark draws them from its own buffers with its own
 *  shader, so clippingPlanes never reach them. It does ship an edit system, and an INVERTED
 *  box sdf with opacity 0 says "everything outside this box goes transparent" — a crop,
 *  evaluated on the GPU, with no buffer rebuild and nothing to undo. Rotation comes free:
 *  Spark encodes the sdf's own quaternion. */
function updateSplatCrop() {
  if (!modelIsSplat || !model || !sparkMod || !cropBoxObj) return
  const sm: any = model.children.find((c: any) => typeof c.getBoundingBox === 'function')
  if (!sm) return
  if (!cropEdit) {
    ;({ edit: cropEdit, sdf: cropSdf } = makeCropEdit())
    // It must be a DESCENDANT of the SplatMesh: that object's own update() is what traverses
    // for edits.
    sm.add(cropEdit)
  }
  // Collected with traverseVisible, so hiding the edit IS the off switch.
  cropEdit.visible = cropOn.value
  cropSdf.position.copy(cropBoxObj.position)
  cropSdf.quaternion.copy(cropBoxObj.quaternion)
  // A BOX sdf reads its scale as HALF-extents (sizes.xyz in Spark's sdf shader), not as a
  // transform: Spark forces the scale to 1 before it decomposes the matrix. Which is exactly
  // what this object's scale already is.
  cropSdf.scale.copy(cropBoxObj.scale)
}

/** The splat crop: an inverted box sdf at zero opacity under a multiply edit. The edit carries
 *  rotation.x = π to undo the SplatMesh's OpenCV flip, so the sdf shares the model-space frame
 *  the crop box is written in. */
function makeCropEdit() {
  const sdf = new sparkMod.SplatEditSdf({ type: 'box', invert: true, opacity: 0 })
  const edit = new sparkMod.SplatEdit({ rgbaBlendMode: 'multiply' })
  // A CHILD, not addSdf(): Spark reads an sdf's matrixWorld, and one registered through
  // addSdf is never in the graph, so it keeps an identity matrix — the box would sit in
  // world space and ignore the model placement entirely.
  edit.add(sdf)
  edit.rotation.x = Math.PI
  return { edit, sdf }
}

/** Hand the planes to every material that draws the model, the depth pass and the contact
 *  shadow included. Driven from renderFrame because Unbake, Smooth and every load REPLACE
 *  materials: one owner in the draw path cannot fall out of step with them the way a handful
 *  of call sites would. Costs one comparison while nothing clips.
 *
 *  The FLOOR rides here rather than on the shadow catcher's depth write, which only ever
 *  reached splats: the catcher is a ShadowMaterial, three marks those transparent, and a
 *  transparent mesh draws after every opaque one — far too late to hide a mesh already in
 *  the colour buffer. Clipping also keeps the buried part out of the depth pass and the
 *  contact shadow, which the depth write never did. */
function applyClipPlanes() {
  const planes = clipPlanesFor({
    cropPlanes, floorPlane,
    crop: cropOn.value, floor: floorClip.value, isSplat: modelIsSplat,
  })
  const count = planes ? planes.length : 0
  // The model also carries the depth_slice planes while they are on; nothing else does.
  modelPlanes.length = 0
  if (planes) modelPlanes.push(...planes)
  if (sliceOn) { updateSlicePlanes(planes); modelPlanes.push(...slicePlanes) }
  const mcount = modelPlanes.length
  // A change in the plane COUNT means the shader has to be rebuilt.
  const set = (m: THREE.Material | THREE.Material[] | null | undefined, p: THREE.Plane[] | null, flip: boolean) => {
    if (!m) return
    for (const one of Array.isArray(m) ? m : [m]) {
      one.clippingPlanes = p
      if (flip) one.needsUpdate = true
    }
  }
  if (mcount || modelClipCount) {
    const p = mcount ? modelPlanes : null, flip = mcount !== modelClipCount
    model?.traverse((c) => { if (c instanceof THREE.Mesh) set(c.material, p, flip) })
    modelClipCount = mcount
  }
  if (count || clipCount) {
    const flip = count !== clipCount
    set(linearDepthMaterial, planes, flip)
    set(meshDepthMaterial, planes, flip)
    set(contactDepthMat, planes, flip)
    clipCount = count
  }
  if (sliceOn) {
    set(slicePreMat, planes, count !== slicePreCount); slicePreCount = count
    set(sliceMarkMat, modelPlanes, mcount !== sliceMarkCount); sliceMarkCount = mcount
  }
}

/** Place the two depth_slice planes for the current camera. The object's own range is its
 *  nearest and farthest vertex along the view axis, counting only what the crop box and the
 *  floor keep (a cropped MoGe scene would otherwise spend the slider on discarded geometry).
 *  Cached until the camera, the model or those planes move.
 *  ponytail: a full vertex scan per camera move while the preview is on; a BVH if it stutters. */
function updateSlicePlanes(keep: THREE.Plane[] | null) {
  if (!model) return
  camera.updateMatrixWorld()
  model.updateMatrixWorld(true)
  const key = camera.matrixWorldInverse.elements.join(',') + '|' + model.matrixWorld.elements.join(',') +
    '|' + (keep ?? []).map((q) => `${q.normal.x},${q.normal.y},${q.normal.z},${q.constant}`).join(';')
  if (key !== sliceRangeKey) {
    sliceRangeKey = key
    let lo = Infinity, hi = -Infinity
    const mv = new THREE.Matrix4()
    model.traverse((c) => {
      if (!(c instanceof THREE.Mesh)) return
      const pos = c.geometry.getAttribute('position')
      if (!pos) return
      const e = mv.multiplyMatrices(camera.matrixWorldInverse, c.matrixWorld).elements
      const W = c.matrixWorld.elements
      vert: for (let i = 0; i < pos.count; i++) {
        const x = pos.getX(i), y = pos.getY(i), zz = pos.getZ(i)
        if (keep) {
          const wx = W[0] * x + W[4] * y + W[8] * zz + W[12]
          const wy = W[1] * x + W[5] * y + W[9] * zz + W[13]
          const wz = W[2] * x + W[6] * y + W[10] * zz + W[14]
          for (const q of keep) if (q.normal.x * wx + q.normal.y * wy + q.normal.z * wz + q.constant < 0) continue vert
        }
        const z = -(e[2] * x + e[6] * y + e[10] * zz + e[14])
        if (z < lo) lo = z
        if (z > hi) hi = z
      }
    })
    if (lo < hi) sliceRange = [lo, hi]
  }
  const [a, b] = sliceDistances(sliceRange[0], sliceRange[1], sliceNear.value, sliceFar.value)
  const d = camera.getWorldDirection(new THREE.Vector3())
  const dc = d.dot(camera.getWorldPosition(new THREE.Vector3()))
  slicePlanes[0].set(d, -(dc + a))               // keeps view distance >= a
  slicePlanes[1].set(d.clone().negate(), dc + b) // keeps view distance <= b
}

/** There is a cut to make: a band narrower than the whole object, on a mesh. */
const sliceActive = () => !!model && !modelIsSplat && !sliceIsWhole(sliceNear.value, sliceFar.value)

/** Mark in the stencil where the cut object is the visible surface, then leave the depth as it
 *  was before (cleared, plus the photo's when Occlude is on) and make the model's materials draw
 *  only on the mark. Returns the undo for the materials. */
function sliceMark(r: THREE.WebGLRenderer, occluding: boolean): (() => void) | null {
  if (!sliceOn || !pivotGroup || !model) return null
  const auto = r.shadowMap.autoUpdate
  r.shadowMap.autoUpdate = false
  for (const mat of [slicePreMat, sliceMarkMat]) {
    const restore = overrideModelMaterials(() => mat)
    r.render(pivotGroup, viewCam())
    restore()
  }
  r.shadowMap.autoUpdate = auto
  r.clearDepth()
  if (occluding) layBackdropDepth()
  const saved: [THREE.Material, boolean, number, number, number][] = []
  model.traverse((c) => {
    if (!(c instanceof THREE.Mesh)) return
    for (const m of Array.isArray(c.material) ? c.material : [c.material]) {
      saved.push([m, m.stencilWrite, m.stencilFunc, m.stencilRef, m.stencilZPass])
      m.stencilWrite = true // three only runs the stencil test with this set
      m.stencilFunc = THREE.EqualStencilFunc
      m.stencilRef = 1
      m.stencilZPass = THREE.KeepStencilOp
    }
  })
  return () => saved.forEach(([m, w, f, ref, z]) => {
    m.stencilWrite = w; m.stencilFunc = f as THREE.StencilFunc; m.stencilRef = ref; m.stencilZPass = z as THREE.StencilOp
  })
}

/** The crop's eight corners as a world-space box. A rotated crop has no axis-aligned form, so
 *  this is its AABB: the smallest upright box that still contains everything kept. */
function cropWorldBox(): THREE.Box3 | null {
  if (!cropBoxObj || !model) return null
  model.updateMatrixWorld(true)
  cropBoxObj.updateMatrixWorld(true)
  const b = new THREE.Box3()
  const v = new THREE.Vector3()
  for (let i = 0; i < 8; i++) {
    v.set(i & 1 ? 1 : -1, i & 2 ? 1 : -1, i & 4 ? 1 : -1).applyMatrix4(cropBoxObj.matrixWorld)
    b.expandByPoint(v)
  }
  return b
}

/** What the camera should frame, in WORLD space. With a crop on, the crop is the answer —
 *  that is the whole reason it exists on a monocular scene model. */
function framingBox(): THREE.Box3 | null {
  if (!model) return null
  if (!cropOn.value) {
    // Per-vertex, and so tighter on a rotated model: exactly what Frame model always used.
    const w = modelBox()
    return w.isEmpty() ? null : w
  }
  const crop = cropWorldBox()
  const c = contentBox()
  const content = c ? c.applyMatrix4(model.matrixWorld) : null
  if (!crop) return content
  // Meeting the content matters when the box has been grown past the model: framing the empty
  // air around it would undo the very zoom the crop was for.
  if (content) {
    const met = crop.clone().intersect(content)
    if (!met.isEmpty()) return met
  }
  return crop
}

/** Box back to the whole model, upright. The starting point you then shrink. */
function fitCrop() {
  ensureCropObjects()
  const b = contentBox()
  if (!b) { status.value = 'No model to fit the crop to'; return }
  b.getCenter(cropBoxObj!.position)
  b.getSize(cropBoxObj!.scale).multiplyScalar(0.5)
  cropBoxObj!.quaternion.identity()
  cropFitted = true
  updateCrop()
  notifyStateChanged()
}

/** Upright again without moving or resizing it. Only worth a button because the box can be
 *  rotated at all: getting back to axis-aligned by hand is fiddly. */
function resetCropRotation() {
  if (!cropBoxObj) return
  cropBoxObj.quaternion.identity()
  updateCrop()
  notifyStateChanged()
}

function toggleCrop() {
  cropOn.value = !cropOn.value
  // Switching it on over a box nobody has sized would crop to a meaningless ±1 cube — on a
  // MoGe scene that is the entire model gone, and it would read as the feature being broken.
  // Start from the content, so turning it on is always a no-op you then shrink.
  if (cropOn.value && !cropFitted) fitCrop()
  else updateCrop()
  // W/E/R follow whatever is being edited: the box while cropping, the object otherwise.
  syncGizmoTarget()
  notifyStateChanged()
}

/** Park the grips on the six face centres at a constant size on screen. Their world position
 *  comes from the box's matrix, so they follow rotation and non-uniform scale for free. */
function updateCropHandles() {
  if (!cropBoxObj || !cropHandles.length) return
  const cam = viewCam()
  cropBoxObj.updateMatrixWorld(true)
  const p = new THREE.Vector3()
  for (const h of cropHandles) {
    const { axis, sign } = h.userData.crop as { axis: number; sign: number }
    p.set(axis === 0 ? sign : 0, axis === 1 ? sign : 0, axis === 2 ? sign : 0)
    h.position.copy(p.applyMatrix4(cropBoxObj.matrixWorld))
    // Sized by distance so a grip stays the same handful of pixels whether you are on top of
    // the model or across the room from it.
    h.scale.setScalar(Math.max(h.position.distanceTo(cam.position) * 0.012, 1e-4))
  }
}

/** The pointer as a ray in the box's PARENT space (model space). Measuring there rather than in
 *  world means the model's own placement and scale never have to be divided back out. */
function cropPointerRay(e: PointerEvent): THREE.Ray | null {
  if (!model || !host.value) return null
  const { x, y, w, h } = brushPoint(e)
  const rc = new THREE.Raycaster()
  rc.setFromCamera(new THREE.Vector2((x / w) * 2 - 1, -(y / h) * 2 + 1), viewCam())
  model.updateMatrixWorld(true)
  return rc.ray.clone().applyMatrix4(new THREE.Matrix4().copy(model.matrixWorld).invert())
}

/** Which grip is under the pointer, if any. Six spheres is a cheap raycast, and it only runs
 *  while the crop is on. */
function cropGripAt(e: PointerEvent): THREE.Mesh | null {
  if (!cropOn.value || !cropHandles.length || !host.value) return null
  const { x, y, w, h } = brushPoint(e)
  const rc = new THREE.Raycaster()
  rc.setFromCamera(new THREE.Vector2((x / w) * 2 - 1, -(y / h) * 2 + 1), viewCam())
  const hit = rc.intersectObjects(cropHandles, false)[0]
  return (hit?.object as THREE.Mesh) ?? null
}

/** Local direction of one of the box's own axes, in parent space. */
function cropAxisDir(axis: number): THREE.Vector3 {
  return new THREE.Vector3(axis === 0 ? 1 : 0, axis === 1 ? 1 : 0, axis === 2 ? 1 : 0)
    .applyQuaternion(cropBoxObj!.quaternion).normalize()
}

function onCropDown(e: PointerEvent): boolean {
  if (e.button !== 0 || gizmoDragging || !cropBoxObj || !model) return false
  const grip = cropGripAt(e)
  if (!grip) return false
  const { axis, sign } = grip.userData.crop as { axis: 0 | 1 | 2; sign: 1 | -1 }
  const axisL = cropAxisDir(axis)
  const startHalf = cropBoxObj.scale.getComponent(axis)
  const origin = cropBoxObj.position.clone().addScaledVector(axisL, sign * startHalf)
  const camL = viewCam().getWorldDirection(new THREE.Vector3())
    .transformDirection(new THREE.Matrix4().copy(model.matrixWorld).invert()).normalize()
  // A plane that CONTAINS the drag axis and faces the camera as squarely as it can: the camera
  // direction with its component along the axis taken out. Without removing that component the
  // plane could sit edge-on to the view and the pointer would ride off to infinity.
  const n = camL.clone().addScaledVector(axisL, -camL.dot(axisL))
  if (n.lengthSq() < 1e-8) return false   // looking straight down the axis: nothing to drag along
  const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(n.normalize(), origin)
  const ray = cropPointerRay(e)
  const hit = ray?.intersectPlane(plane, new THREE.Vector3())
  if (!hit) return false
  cropDrag = {
    axis, sign, plane, axisL, origin,
    startHalf, startCentre: cropBoxObj.position.clone(),
    lastT: hit.sub(origin).dot(axisL), acc: 0,
  }
  cropDragging.value = true
  applyControlsEnabled()
  try { (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId) } catch { /* no live pointer */ }
  return true
}

function onCropMove(e: PointerEvent): boolean {
  if (!cropDrag || !cropBoxObj) return false
  const d = cropDrag
  const ray = cropPointerRay(e)
  const hit = ray?.intersectPlane(d.plane, new THREE.Vector3())
  if (!hit) return true
  const t = hit.sub(d.origin).dot(d.axisL)
  // Accumulate the POINTER's movement, gained, and derive the face from the START size. The
  // other way round — gaining the object's own step each frame — leaves the pointer ahead of
  // the face, so the next frame reads a bigger delta and Shift quietly does nothing. Same
  // reason the gizmo damps the pointer rather than the object.
  d.acc += (t - d.lastT) * (isFine(e) ? FINE_GAIN : 1)
  d.lastT = t
  const { half, shift } = dragFace(d.startHalf, d.sign, d.acc)
  cropBoxObj.scale.setComponent(d.axis, half)
  cropBoxObj.position.copy(d.startCentre).addScaledVector(d.axisL, shift)
  updateCrop()
  return true
}

function onCropUp(): boolean {
  if (!cropDrag) return false
  cropDrag = null
  cropDragging.value = false
  applyControlsEnabled()
  notifyStateChanged()
  return true
}

function setHelpersVisible(v: boolean) {
  cropHelpersOn = v
  if (mirrorLine) mirrorLine.visible = v
  if (cropBoxObj) cropBoxObj.visible = v && cropOn.value
  for (const h of cropHandles) h.visible = v && cropOn.value && !gizmoDragging
  if (maskOverlay) maskOverlay.visible = v
  if (brushRing && !v) brushRing.visible = false   // never in an export; hover brings it back
  for (const e of lightObjs.values()) if (e.helper) e.helper.visible = v
}
/** They are only ever toggled as a group, so one of them speaks for all. Needed because
 *  capture() hides them and then calls renderContactShadow, which must put back what it
 *  found — restoring them to `true` there would bake the helpers into the exported frame. */
function helpersVisible() {
  for (const e of lightObjs.values()) if (e.helper) return e.helper.visible
  if (mirrorLine) return mirrorLine.visible
  return cropHelpersOn
}


function cameraInfo() {
  const q = camera.quaternion
  const t = controls?.target ?? new THREE.Vector3()
  const xyz = (v: THREE.Vector3 | THREE.Euler) => ({ x: v.x, y: v.y, z: v.z })
  return {
    position: xyz(camera.position),
    target: xyz(t),
    quaternion: { x: q.x, y: q.y, z: q.z, w: q.w },
    fov: camera.fov,
    zoom: camera.zoom,
    cameraType: 'perspective',
    aspect: camera.aspect,
    near: camera.near,
    far: camera.far,
  }
}

/** Render scene / mask / normal at an exact size, off the live viewport size. */
/** PNG of the canvas as it is NOW: toBlob copies the bitmap when called and encodes off the main
 *  thread, so the next pass can draw straight away. toDataURL blocked the page for each pass
 *  and handed back base64 strings a third bigger than the file. */
function canvasPng(cv: HTMLCanvasElement) {
  return new Promise<Blob>((ok, fail) =>
    cv.toBlob((b) => (b ? ok(b) : fail(new Error('PNG encode failed'))), 'image/png'))
}

async function capture(width: number, height: number) {
  const r = renderer.value
  if (!r) throw new Error('viewport not ready')
  const prevSize = r.getSize(new THREE.Vector2())
  const prevAspect = camera.aspect
  const prevRatio = r.getPixelRatio()
  const gridWasVisible = !!grid?.visible
  const gizmoWasVisible = !!gizmoHelper?.visible

  if (grid) grid.visible = false // never bake the grid into an export
  if (gizmoHelper) gizmoHelper.visible = false // nor the transform gizmo
  setHelpersVisible(false) // nor the light helpers
  // Nor the depth-range lines: they live in `scene`, so the colour composite would bake
  // them in. renderDepthPass hides them for the depth pass on its own.
  const rangeWasVisible = !!rangeGizmo?.visible
  if (rangeGizmo) rangeGizmo.visible = false
  // The viewport renders at devicePixelRatio, but the export must be EXACTLY width×height
  // pixels — at ratio 2 the PNG would come out doubled.
  r.setPixelRatio(1)
  r.setSize(width, height, false)
  camera.aspect = width / height
  camera.updateProjectionMatrix()
  fitBackground()

  // 1. The full composite: model over the backdrop (with the grounding shadow, and the
  //    photo's depth occluding the model if Occlude is on). Re-bake the contact shadow so
  //    it matches the export camera exactly.
  if (contact.value) { renderContactShadow(); contactDirty = false }
  renderFrame()
  const scene_ = canvasPng(r.domElement)

  // 2. The model alone on transparency. Its alpha is also the mask, so one render serves
  //    both — no reason to draw the same thing twice. The shadow catcher stays out: its
  //    shadow would bleed into the mask, which is meant to be the silhouette. The shadow
  //    lives in the composite above.
  const catcherWasVisible = !!shadowCatcher?.visible
  if (shadowCatcher) shadowCatcher.visible = false
  // The grounding shadow is not part of the silhouette (nor of the depth surface below) —
  // hide it for the mask AND the depth pass; restored with the catcher at the end.
  const contactWasVisible = !!contactGroup?.visible
  if (contactGroup) contactGroup.visible = false
  r.setClearColor(0x000000, 0)
  renderFrame(false)
  const object = canvasPng(r.domElement)

  // 2b. depth_slice: the same pass with the object cut to its depth band. Only when there is a
  //     cut; without one Python hands on `mask`, which is what the whole band would render.
  let slice: Promise<Blob> | undefined
  if (sliceActive()) {
    renderFrame(false, true)
    slice = canvasPng(r.domElement)
  }

  // 3. Depth — the exact pass the Depth tab previews, gizmo excluded.
  renderDepthPass(true)
  const depth = canvasPng(r.domElement)

  // 4. The painted 3D mask, seen from this camera: white where painted, black elsewhere.
  //    Only when there is paint; an all-black mask would just cost an upload.
  let paintMask: Promise<Blob> | undefined
  let mask3d: { data: string; count: number } | null = null
  if (maskHasPaint.value) {
    scene.overrideMaterial = maskExportMat
    renderFrame(false)
    scene.overrideMaterial = null
    paintMask = canvasPng(r.domElement)
    mask3d = packMask3d()
  }

  // 5. Lineart: the ghost view's contour detector, white on black (canny / lineart ControlNet).
  renderLineart(r, width, height)
  const lineart = canvasPng(r.domElement)

  if (shadowCatcher) shadowCatcher.visible = catcherWasVisible
  if (contactGroup) contactGroup.visible = contactWasVisible
  if (grid) grid.visible = gridWasVisible
  if (gizmoHelper) gizmoHelper.visible = gizmoWasVisible
  if (rangeGizmo) rangeGizmo.visible = rangeWasVisible
  setHelpersVisible(true)
  r.setClearColor(0x000000, 0)
  r.setPixelRatio(prevRatio)
  r.setSize(prevSize.x, prevSize.y, false)
  camera.aspect = prevAspect
  camera.updateProjectionMatrix()
  fitBackground()
  wake() // the canvas is left holding the last export pass

  const [sceneBlob, objectBlob, depthBlob, paintBlob, lineartBlob, sliceBlob] = await Promise.all([scene_, object, depth, paintMask, lineart, slice])
  return { scene: sceneBlob, object: objectBlob, depth: depthBlob, paintMask: paintBlob, lineart: lineartBlob, slice: sliceBlob, mask3d,
           camera_info: cameraInfo() }
}

async function setSceneDepth(ref: { filename: string; type: string; subfolder: string } | null) {
  if (ref && sceneDepthTexture && refKey(ref) === depthKey) return
  depthKey = ref ? refKey(ref) : ''
  if (!ref) {
    sceneDepthTexture?.dispose()
    sceneDepthTexture = null
    depthPixels = null
    bgDepthMaterial.uniforms.depthMap.value = null
    hasSceneDepth.value = false
    return
  }
  const texture = await new THREE.TextureLoader().loadAsync(viewUrl(ref))
  // Read the map's raw values: a colour transform here would shift every distance.
  texture.colorSpace = THREE.NoColorSpace
  texture.minFilter = THREE.LinearFilter
  texture.magFilter = THREE.LinearFilter
  sceneDepthTexture?.dispose()
  sceneDepthTexture = texture
  depthPixels = readDepthPixels(texture.image as CanvasImageSource)
  bgDepthMaterial.uniforms.depthMap.value = texture
  hasSceneDepth.value = true
  fitBackground()
}

/** One 256×256 read of the map, cached for the floor fit. */
function readDepthPixels(img: CanvasImageSource | undefined) {
  if (!img) return null
  const w = 256
  const h = 256
  const cv = document.createElement('canvas')
  cv.width = w
  cv.height = h
  const ctx = cv.getContext('2d', { willReadFrequently: false })
  if (!ctx) return null
  ctx.drawImage(img, 0, 0, w, h)
  return { data: ctx.getImageData(0, 0, w, h).data, w, h }
}

// Columns in the floor-sampling grid. Also the pair stride of the Theil–Sen fit: one column
// apart is the same row (same distance, no information), one stride apart is the next row.
const SAMPLE_COLS = 19

function median(arr: number[]) {
  const s = [...arr].sort((x, y) => x - y)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

type AutoFit = { near: number; far: number } | { error: string }

/** Auto-fit scene_depth_near/far against the fSpy ground plane. For pixels in the lower
 *  band of the frame we know BOTH the map's grey and the true view distance (ray to y=0
 *  with the calibrated camera). In inverse space 1/z is LINEAR in the grey (1/z = a + b·d),
 *  so a robust Theil–Sen line through the samples yields dFar = 1/a, dNear = 1/(a+b).
 *  Furniture in the band contaminates single samples; the median fit shrugs them off.
 *  Silent and side-effect free: with Auto on this runs every frame. */
function fitRangeToSceneDepth(): AutoFit {
  const px = depthPixels
  if (!px) return { error: 'no depth map' }
  const cw = px.w
  const ch = px.h
  const invert = bgDepthMaterial.uniforms.invert.value > 0.5
  // The map is cover-fitted on screen; undo that fit to read the right texel per pixel.
  const sx = bgDepthMesh?.scale.x ?? 1
  const sy = bgDepthMesh?.scale.y ?? 1
  const fwd = camera.getWorldDirection(new THREE.Vector3())
  const ds: number[] = []
  const ys: number[] = []
  for (let gy = 0; gy < 15; gy++) {
    for (let gx = 0; gx < SAMPLE_COLS; gx++) {
      const nx = -0.9 + gx * 0.1
      const ny = -0.95 + gy * 0.05 // lower band: where the floor lives
      const lx = nx / sx
      const ly = ny / sy
      if (Math.abs(lx) > 1 || Math.abs(ly) > 1) continue
      const dir = new THREE.Vector3(nx, ny, 0.5).unproject(camera).sub(camera.position).normalize()
      const t = -camera.position.y / dir.y
      if (!(t > 0) || !isFinite(t)) continue // this pixel's ray never lands on the floor
      const z = t * dir.dot(fwd) // view depth, the same axis vZ measures
      if (!(z > 1e-3)) continue
      const u = (lx + 1) / 2
      const v = (ly + 1) / 2
      let d = px.data[(Math.round((1 - v) * (ch - 1)) * cw + Math.round(u * (cw - 1))) * 4] / 255
      if (invert) d = 1 - d
      ds.push(d)
      ys.push(1 / z)
    }
  }
  if (ds.length < 30) return { error: 'not enough floor in view' }
  if (Math.max(...ds) - Math.min(...ds) < 0.08) return { error: 'floor greys are flat' }
  // Theil–Sen, but over a DETERMINISTIC set of pairs. Random pairs (the first version)
  // give a slightly different fit each call, which is invisible for a one-shot button and
  // intolerable once Auto re-fits every frame: the range would jitter, and with it the
  // gizmo and the widget write-back, on a camera that is not even moving. Striding by the
  // grid's row width pairs samples from different rows, which is where the depth spread is.
  const slopes: number[] = []
  for (let s = SAMPLE_COLS; s < ds.length; s += SAMPLE_COLS) {
    for (let i = 0; i + s < ds.length; i++) {
      if (Math.abs(ds[i] - ds[i + s]) < 0.05) continue
      slopes.push((ys[i] - ys[i + s]) / (ds[i] - ds[i + s]))
    }
  }
  if (!slopes.length) return { error: 'degenerate samples' }
  const b = median(slopes)
  const a = median(ds.map((d, i) => ys[i] - b * d))
  const near = 1 / (a + b)
  const far = a > 1e-6 ? 1 / a : 10000 // a≈0: the darkest grey sits at infinity
  if (!(b > 0) || !isFinite(near) || near <= 0 || !(far > near)) return { error: 'no clean floor fit' }
  return { near, far }
}

/** No scene map to fit against: bracket the object's own view-z span instead, which is the
 *  range that spends the full 0..1 on the object — and which moves with the camera, so it
 *  is the fit that actually wants re-running continuously. */
function fitRangeToObject(): AutoFit {
  const span = objectZSpan()
  if (!span) return { error: 'no model' }
  return { near: span.lo, far: span.hi }
}

const computeAutoRange = (): AutoFit =>
  (sceneDepthTexture ? fitRangeToSceneDepth() : fitRangeToObject())

/** With Auto on, the fit is the BASE and Near/Far are offsets on top of it — pad the front,
 *  give the back some headroom, without losing the tracking. Called from the render paths,
 *  so the export is fitted to the camera it is actually being taken from. */
function refreshAutoRange() {
  if (!autoZ.value) return
  const fit = computeAutoRange()
  if ('error' in fit) { autoErr.value = fit.error; return }
  autoErr.value = ''
  applyDepthRange(fit.near + nearOff.value, fit.far + farOff.value, true)
}

function toggleAutoZ() {
  autoZ.value = !autoZ.value
  if (autoZ.value) refreshAutoRange()
  // Turning it OFF freezes: dNear/dFar keep the last fitted value and the fields go back to
  // editing them as absolutes. Nothing jumps, so the toggle doubles as a one-shot fit —
  // which is why Manual is forced on here: without it the no-map path would fall back to
  // the historic auto-fit curve and the picture WOULD jump. The checkbox reappears ticked,
  // so it is one click to go back to the old behaviour.
  else {
    autoErr.value = ''
    depthManual.value = true
    flushWriteback()
  }
}

// The node's widgets are persistence and display only — the uniform is what renders. So the
// continuous path writes the uniform every frame and the widgets at most every 300 ms;
// emitting per frame would repaint the canvas 60×/s for a value nothing reads that fast.
let writebackTimer = 0
function queueWriteback() {
  if (writebackTimer) return
  writebackTimer = window.setTimeout(flushWriteback, 300)
}
function flushWriteback() {
  if (writebackTimer) { clearTimeout(writebackTimer); writebackTimer = 0 }
  emit('calibrated', dNearUI.value, dFarUI.value)
}

/** The one write point for the range: uniform (what renders NOW — capture runs before the
 *  backend folds anything back) + mirror + the node's own widgets, via the same event Auto Z
 *  has always used. `deferred` batches the widget write for the per-frame callers. */
function applyDepthRange(near: number, far: number, deferred = false) {
  const n = Math.max(0.01, near)
  const f = Math.max(n + 0.02, far)
  bgDepthMaterial.uniforms.dNear.value = n
  bgDepthMaterial.uniforms.dFar.value = f
  // Guarded so a still camera does not re-render the panel every frame.
  if (Math.abs(dNearUI.value - n) > 1e-4) dNearUI.value = n
  if (Math.abs(dFarUI.value - f) > 1e-4) dFarUI.value = f
  if (deferred) queueWriteback()
  else flushWriteback()
}
// With Auto on the fields edit the OFFSET, not the value: same two controls, and the
// refresh on the next frame turns them back into an absolute range.
function setDepthNear(v: number) {
  if (autoZ.value) { nearOff.value = v; refreshAutoRange() }
  else applyDepthRange(v, dFarUI.value)
}
function setDepthFar(v: number) {
  if (autoZ.value) { farOff.value = v; refreshAutoRange() }
  else applyDepthRange(dNearUI.value, v)
}

// Mirror the uniforms into the panel (loadScene sets them from the node's widgets).
function syncDepthUI() {
  depthInvertUI.value = bgDepthMaterial.uniforms.invert.value > 0.5
  dNearUI.value = bgDepthMaterial.uniforms.dNear.value
  dFarUI.value = bgDepthMaterial.uniforms.dFar.value
}
/** Both entry points (the Depth tab and the Occlude tab, where the post-invert grey is what
 *  the band keys off) route through here, so there is one state and one fold-back. */
function setDepthInvertUI(b: boolean) {
  depthInvertUI.value = b
  bgDepthMaterial.uniforms.invert.value = b ? 1 : 0
  emit('widget', 'scene_depth_invert', b)
}
/** Which curve the map's grey follows, so the object can be remapped onto it. The node's combo
 *  is the persisted form, hence the string rather than the boolean used everywhere else here. */
function setDepthSpace(inverse: boolean) {
  sceneDepthInverseSpace.value = inverse
  emit('widget', 'scene_depth_space', inverse ? 'inverse (disparity)' : 'linear (metric)')
}
function setOccFrom(v: number) { occFrom.value = v; bgDepthMaterial.uniforms.occFrom.value = v }
function setOccTo(v: number) { occTo.value = v; bgDepthMaterial.uniforms.occTo.value = v }

/** The scene the backend resolved on execute. Throws when its model did not load: a render of
 *  what is on screen would not be a render of that scene. */
async function loadScene(payload: any) {
  await setModel(payload.model ?? null)
  if (payload.mask3d) await applyMask3d(payload.mask3d)
  await setBackground(payload.bg_image ?? null)
  await setSceneDepth(payload.scene_depth ?? null)
  bgDepthMaterial.uniforms.invert.value = payload.scene_depth_invert ? 1 : 0
  // Still tracked for the depth EXPORT's object-tone remap (linearDepthMaterial), not occlusion.
  sceneDepthInverseSpace.value = payload.scene_depth_inverse_space !== false
  if (typeof payload.scene_depth_near === 'number') {
    bgDepthMaterial.uniforms.dNear.value = payload.scene_depth_near
  }
  if (typeof payload.scene_depth_far === 'number') {
    bgDepthMaterial.uniforms.dFar.value = payload.scene_depth_far
  }
  syncDepthUI()
  // React only to the CONNECTED/DISCONNECTED edge, not to every run: re-locking
  // on each execute would make unlocking useless.
  const injected = !!payload.camera_info
  if (injected !== hasCamera.value) {
    hasCamera.value = injected
    if (injected) {
      if (!lockChosenByUser) camLocked.value = true
    } else {
      camLocked.value = false      // nothing to protect -> free camera
      lockChosenByUser = false     // a future solve locks by default again
    }
    applyControlsEnabled()
  }
  // Pins own the camera while there are any: a wired one is where they start, and re-applying it
  // on every run would throw the fit away. Clearing the pins hands it back.
  if (payload.camera_info && !pins.value.length) applyCameraInfo(payload.camera_info)
  if (payload.model_3d_info) applyModelInfo(payload.model_3d_info)
  wake(3000) // a big splat takes a few sorts to settle
  if (payload.model && loadedModelKey !== refKey(payload.model)) throw new Error(status.value || 'model not loaded')
}

function setFloorClip(on: boolean) {
  floorClip.value = on
  // What hides a SPLAT: Spark's shader never sees a clipping plane, but the catcher is drawn
  // in the same late pass a splat is, so its depth does reach one. Meshes are clipped instead,
  // from applyClipPlanes on the next frame.
  if (shadowCatcher) (shadowCatcher.material as THREE.Material).depthWrite = on
}

function toggleGrid() {
  showGrid.value = !showGrid.value
  if (grid) grid.visible = showGrid.value
}

/** Single owner of controls.enabled: the lock AND the gizmo drag both suppress
 *  orbiting, so neither may write the flag directly or they undo each other. */
function applyControlsEnabled() {
  if (controls) controls.enabled = !camLocked.value && !gizmoDragging && !cropDragging
}

function toggleCamLock() {
  camLocked.value = !camLocked.value
  lockChosenByUser = true
  applyControlsEnabled()
  status.value = camLocked.value ? 'Camera locked' : 'Camera free'
}

/** Store the current viewpoint in a slot. Overwrites without asking: a slot is a working
 *  bookmark, and one click to re-park it is the whole point. */
function saveCamSlot(i: number) {
  camSlots.value[i] = { cam: cameraInfo(), roll: roll.value }
  status.value = `Camera ${i + 1} saved`
}

/** Go back to a stored viewpoint. An empty slot stores instead, so a slot never does nothing. */
function recallCamSlot(i: number) {
  const slot = camSlots.value[i]
  if (!slot) { saveCamSlot(i); return }
  // Same rule as Frame model: recalling moves the camera, which is what the lock forbids.
  if (camLocked.value) { status.value = 'Camera is locked — unlock to recall'; return }
  setOrthoView(false) // a saved view is a lens view; ortho is only ever the axis look
  applyCameraInfo(slot.cam)
  applyRoll(slot.roll) // after the pose: the roll axis IS the view direction it just set
  status.value = ''
}

function frameModel() {
  // Framing moves the camera, which is exactly what the lock exists to prevent.
  if (camLocked.value) { status.value = 'Camera is locked — unlock to reframe'; return }
  if (!model) return
  const box = framingBox()
  if (!box) return
  const size = box.getSize(new THREE.Vector3()).length()
  const center = box.getCenter(new THREE.Vector3())
  if (!isFinite(size) || size <= 0) return
  controls?.target.copy(center)
  camera.position.copy(center).add(new THREE.Vector3(0.6, 0.4, 1).normalize().multiplyScalar(size * 1.4))
  camera.updateProjectionMatrix()
  controls?.update()
}

/** Draw the axis gizmo on top of whatever the frame ended up being.
 *
 *  ONLY from the loop, never from renderFrame — capture() calls renderFrame directly, so the
 *  gizmo stays out of the exported image for free rather than by remembering to hide it.
 *
 *  autoClear has to go off around it: ViewHelper.render() calls renderer.render(), which with
 *  autoClear on would wipe the colour buffer and leave nothing but the gizmo on screen. */
/** The canvas as the ViewHelper should see it: a rect in UNSCALED canvas pixels, matching the
 *  offsetWidth/offsetHeight it measures everything else with. See onViewHelperClick. */
function viewHelperEl(el: HTMLCanvasElement): any {
  return {
    get offsetWidth() { return el.offsetWidth },
    get offsetHeight() { return el.offsetHeight },
    getBoundingClientRect() {
      return unscaledRect(el.getBoundingClientRect(), el.offsetWidth, el.offsetHeight)
    },
  }
}

function drawViewHelper() {
  const r = renderer.value
  if (!r || !viewHelper) return
  r.autoClear = false
  viewHelper.render(r)
  r.autoClear = true
}

/** Click an axis of the gizmo to fly to that view. It reads the pointer against the gizmo's
 *  own corner, so a click anywhere else falls through to the orbit as before.
 *
 *  The zoom compensation is not optional here: ViewHelper.handleClick mixes
 *  getBoundingClientRect() (which INCLUDES LiteGraph's CSS zoom) with offsetWidth (which does
 *  not), so on a graph at any zoom but 1 the hit area drifts away from the drawn gizmo. Both
 *  the rect it sees (viewHelperEl) and the pointer we hand it are put back in unscaled canvas
 *  space, which is also the space its render() draws in. */
function onViewHelperClick(ev: PointerEvent) {
  // The lock exists to protect a solved camera, and this moves it as surely as an orbit does.
  const el = renderer.value?.domElement
  if (!viewHelper || !el || camLocked.value || gizmoDragging) return
  // The flight is around viewHelper.center, so that point is what ends up in the middle of the
  // screen. Left on the orbit target it is the world origin, and a model sitting anywhere else
  // just swings past — which is the "it only turns the camera where it already was" report.
  const c = viewCentre()
  viewHelper.center.copy(c)
  const p = unzoomedClient(el.getBoundingClientRect(), el.offsetWidth, ev.clientX, ev.clientY)
  if (!viewHelper.handleClick(p as PointerEvent)) return
  // The orbit target has to follow, or the first drag afterwards snaps the view back.
  controls?.target.copy(c)
  setOrthoView(true)
  ev.stopPropagation()
}

/** What a view should look AT: the model, falling back to the orbit target when there is none. */
function viewCentre(): THREE.Vector3 {
  const b = framingBox()
  if (b && !b.isEmpty()) return b.getCenter(new THREE.Vector3())
  return controls?.target.clone() ?? new THREE.Vector3()
}

function forceResize(): boolean {
  const el = host.value
  if (!el || el.clientWidth < 1 || el.clientHeight < 1) return false
  resize()
  return true
}

function serialise(): string {
  return JSON.stringify({
    showGrid: showGrid.value,
    floorClip: floorClip.value,
    pins: pins.value,
    pinLens: pinLens.value,
    ghost: { on: ghostView.value, opacity: ghostOpacity.value, detail: ghostDetail.value, back: ghostBack.value },
    camLocked: camLocked.value,
    camera: cameraInfo(),
    roll: roll.value,
    camSlots: camSlots.value,
    bgColor: bgColor.value,
    showBg: showBg.value,
    env: env.value,
    lightAz: lightAz.value,
    lightEl: lightEl.value,
    lightInt: lightInt.value,
    shadows: shadows.value,
    shadowSoft: shadowSoft.value,
    shadowStr: shadowStr.value,
    contact: contact.value,
    contactStr: contactStr.value,
    contactBlur: contactBlur.value,
    contactSlab: contactSlab.value,
    occlude: occlude.value,
    occFrom: occFrom.value,
    occTo: occTo.value,
    sliceNear: sliceNear.value,
    sliceFar: sliceFar.value,
    depthView: depthView.value,
    showRange: showRange.value,
    depthManual: depthManual.value,
    autoZ: autoZ.value,
    nearOff: nearOff.value,
    farOff: farOff.value,
    // The node's widgets own these; kept here so the tab reads true after a reload, before
    // the first run pushes them back.
    dNear: dNearUI.value,
    dFar: dFarUI.value,
    depthInvert: depthInvertUI.value,
    depthInverseSpace: sceneDepthInverseSpace.value,
    unbake: unbake.value,
    smooth: smooth.value,
    autoSmooth: autoSmooth.value,
    lights: lights.map((c) => ({ ...c })),
    object: {
      pos: { ...objPos },
      rot: { ...objRot },
      scale: objScale.value,
      pivot: pivotMode.value,
      pivotC: { x: pivotCustom.x, y: pivotCustom.y, z: pivotCustom.z },
      originQ: originQ.toArray(),
      gizmoSpace: gizmoSpace.value,
      mirrorGuide: mirrorGuide.value,
      // The box's own transform IS the state: centre, orientation and half-extents.
      crop: cropBoxObj
        ? {
            on: cropOn.value, fitted: cropFitted,
            pos: cropBoxObj.position.toArray(),
            quat: cropBoxObj.quaternion.toArray(),
            half: cropBoxObj.scale.toArray(),
          }
        : { on: cropOn.value, fitted: cropFitted },
    },
    // Absent when nothing is painted. A mask still waiting for its model is kept as it
    // came, so a save before the model loads does not lose it.
    mask3d: encodeMask3d() ?? (pendingMask3d || undefined),
  })
}

function deserialise(json: string) {
  wake()
  try {
    const s = JSON.parse(json)
    if (typeof s.camLocked === 'boolean') {
      // A saved lock state IS the user's opinion — keep it across reloads and
      // don't let the next camera injection override it.
      camLocked.value = s.camLocked
      lockChosenByUser = true
      applyControlsEnabled()
    }
    // showBg first: setBgColor writes the quad through applyBackdrop, which reads it.
    if (typeof s.showBg === 'boolean') showBg.value = s.showBg
    // A saved `false` can only have been produced by clicking the hide button, and that
    // button only exists while a plate is wired — so it proves one was. Seeding the flank
    // with it is what stops the first run after a reload from undoing a deliberate hide.
    // No new serialised field, so workflows saved before this behave the same way.
    bgWired = s.showBg === false
    if (typeof s.bgColor === 'string') setBgColor(s.bgColor)
    else applyBackdrop()
    if (typeof s.floorClip === 'boolean') setFloorClip(s.floorClip)
    if (Array.isArray(s.pins)) pins.value = s.pins
    if (typeof s.pinLens === 'boolean') pinLens.value = s.pinLens
    if (typeof s.ghost?.on === 'boolean') ghostView.value = s.ghost.on
    if (typeof s.ghost?.opacity === 'number') ghostOpacity.value = Math.min(1, Math.max(0, s.ghost.opacity))
    if (typeof s.ghost?.back === 'boolean') ghostBack.value = s.ghost.back
    if (typeof s.ghost?.detail === 'number') ghostDetail.value = Math.min(1, Math.max(0, s.ghost.detail))
    if (typeof s.showGrid === 'boolean') {
      showGrid.value = s.showGrid
      if (grid) grid.visible = s.showGrid
    }
    const num = (v: any, target: { value: number }) => {
      if (typeof v === 'number') target.value = v
    }
    num(s.env, env)
    num(s.lightAz, lightAz)
    num(s.lightEl, lightEl)
    num(s.lightInt, lightInt)
    num(s.shadowSoft, shadowSoft)
    num(s.shadowStr, shadowStr)
    num(s.contactStr, contactStr)
    num(s.contactBlur, contactBlur)
    // Absolute since 2026-07-31. States saved before that carry `contactSpread`, a fraction of
    // the model height, and are simply dropped — the slab is a taste knob, not worth a migration.
    num(s.contactSlab, contactSlab)
    if (typeof s.shadows === 'boolean') shadows.value = s.shadows
    if (typeof s.contact === 'boolean') contact.value = s.contact
    if (typeof s.occlude === 'boolean') occlude.value = s.occlude
    if (typeof s.unbake === 'boolean') unbake.value = s.unbake
    if (typeof s.smooth === 'number') { smooth.value = s.smooth; applySmoothNormals() }
    // Absent in workflows saved before auto-smooth existed: those keep the default (on), so a
    // normal-less mesh that used to render faceted now renders smooth. The watcher re-applies.
    if (typeof s.autoSmooth === 'boolean') autoSmooth.value = s.autoSmooth
    if (typeof s.depthInvert === 'boolean') setDepthInvertUI(s.depthInvert)
    if (typeof s.depthInverseSpace === 'boolean') setDepthSpace(s.depthInverseSpace)
    if (typeof s.occFrom === 'number') setOccFrom(s.occFrom)
    if (typeof s.occTo === 'number') setOccTo(s.occTo)
    if (typeof s.sliceNear === 'number') sliceNear.value = s.sliceNear
    if (typeof s.sliceFar === 'number') sliceFar.value = s.sliceFar
    if (typeof s.depthView === 'boolean') depthView.value = s.depthView
    if (typeof s.showRange === 'boolean') showRange.value = s.showRange
    if (typeof s.depthManual === 'boolean') depthManual.value = s.depthManual
    if (typeof s.autoZ === 'boolean') autoZ.value = s.autoZ
    if (typeof s.nearOff === 'number') nearOff.value = s.nearOff
    if (typeof s.farOff === 'number') farOff.value = s.farOff
    // Restore the display only — no emit: the node restores its own widgets, and the next
    // run pushes them back through loadScene anyway.
    if (typeof s.dNear === 'number') bgDepthMaterial.uniforms.dNear.value = s.dNear
    if (typeof s.dFar === 'number') bgDepthMaterial.uniforms.dFar.value = s.dFar
    syncDepthUI()
    if (Array.isArray(s.lights)) {
      for (const id of [...lightObjs.keys()]) removeLight(id) // clear any current rig
      lights.length = 0
      lightSeq = 1
      for (const c of s.lights) {
        if (!c || typeof c !== 'object') continue // old point/spot lights load as fill too
        const cfg: LightCfg = {
          id: lightSeq++,
          x: +c.x || 0, y: +c.y || 0, z: +c.z || 0,
          tx: +c.tx || 0, ty: +c.ty || 0, tz: +c.tz || 0,
          color: typeof c.color === 'string' ? c.color : '#ffffff',
          intensity: +c.intensity || 0,
          size: typeof c.size === 'number' ? c.size : 3,
          shadow: !!c.shadow,
        }
        lights.push(cfg)
        makeLightObjects(cfg)
      }
      selectedLightId.value = null
    }
    if (contactGroup) contactGroup.visible = contact.value
    if (s.object) {
      const m3 = s.mask3d
      if (m3 && typeof m3.count === 'number' && typeof m3.rle === 'string') {
        pendingMask3d = { count: m3.count, rle: m3.rle }
        applyPendingMask3d()   // the model may already be there, else setModel picks it up
      }
      const o = s.object
      if (o.pos) Object.assign(objPos, o.pos)
      if (o.rot) Object.assign(objRot, o.rot)
      if (typeof o.scale === 'number') objScale.value = o.scale
      if (o.pivotC) pivotCustom.set(o.pivotC.x ?? 0, o.pivotC.y ?? 0, o.pivotC.z ?? 0)
      // Absent before origin rotation existed: identity, the old behaviour.
      if (Array.isArray(o.originQ) && o.originQ.length === 4 && o.originQ.every((n: any) => Number.isFinite(n))) originQ.fromArray(o.originQ).normalize()
      else originQ.identity()
      if (o.pivot === 'bottom' || o.pivot === 'center' || o.pivot === 'origin' || o.pivot === 'custom') pivotMode.value = o.pivot
      // Absent in workflows saved before the toggle existed: those keep three's default, world.
      if (o.gizmoSpace === 'world' || o.gizmoSpace === 'local') setGizmoSpace(o.gizmoSpace)
      if (['none', 'X', 'Y', 'Z'].includes(o.mirrorGuide)) { mirrorGuide.value = o.mirrorGuide; buildMirrorGuide() }
      // Absent in workflows saved before the crop existed: those stay uncropped, as they were.
      if (o.crop) {
        ensureCropObjects()
        const arr3 = (v: any) => Array.isArray(v) && v.length >= 3 && v.every((n: any) => Number.isFinite(n))
        if (arr3(o.crop.pos)) cropBoxObj!.position.fromArray(o.crop.pos)
        if (arr3(o.crop.half)) cropBoxObj!.scale.fromArray(o.crop.half)
        if (Array.isArray(o.crop.quat) && o.crop.quat.length >= 4 && o.crop.quat.every((n: any) => Number.isFinite(n))) {
          cropBoxObj!.quaternion.fromArray(o.crop.quat).normalize()
        }
        // A restored box IS a sized one: without this, switching it off and on would refit to
        // the content and throw away the box that came back with the workflow.
        cropFitted = o.crop.fitted !== false
        cropOn.value = !!o.crop.on
      }
      // The model may not be loaded yet — setModel recomputes the pivot and re-applies.
      recomputePivot()
      applyObjectTransform()
      updateCrop()
    }
    applyLighting()
    if (s.camera) applyCameraInfo(s.camera)
    // After the camera: the roll axis is the view direction, which the line above just set.
    if (typeof s.roll === 'number') applyRoll(s.roll)
    // Slots are plain data; keep the array's length ours so a stale blob can't grow the strip.
    if (Array.isArray(s.camSlots)) {
      for (let i = 0; i < CAM_SLOTS; i++) {
        const v = s.camSlots[i]
        camSlots.value[i] = v?.cam?.position ? { cam: v.cam, roll: typeof v.roll === 'number' ? v.roll : 0 } : null
      }
    }
  } catch {
    /* a malformed blob must not take the viewport down */
  }
}

/** Maya's tool cluster: Q select, W move, E rotate, R scale.
 *
 *  Q and E are free, but **w and r are ComfyUI's** (`Workspace.ToggleSidebarTab.workflows` and
 *  `Comfy.RefreshNodeDefinitions` — checked against the shipped keybinding table, not guessed).
 *  Refresh in particular is the one that re-runs beforeRegisterNodeDef, so letting it through
 *  would be actively harmful. The handler therefore has to CONSUME the key.
 *
 *  That is why it listens on `window` in CAPTURE: ComfyUI binds on `document` (one capture, one
 *  bubble), and window precedes document on the way down, so this runs first whatever the
 *  registration order. Scope keeps it polite — only while the pointer is over the viewport, or
 *  while the modal is open — so the keys behave exactly as they do in a DCC and stay ComfyUI's
 *  everywhere else. */
const GIZMO_KEYS: Record<string, 'translate' | 'rotate' | 'scale'> = {
  w: 'translate', e: 'rotate', r: 'scale',
}
let pointerInView = false
function onViewEnter() { pointerInView = true }
/** Hovering the viewer takes focus so the wheel stays here (see data-capture-wheel). Never from
 *  a field the user is typing in, and handed back on the way out. */
function claimWheel(e: PointerEvent) {
  const a = document.activeElement as HTMLElement | null
  if (a && a !== document.body && (a.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName))) return
  ;(e.currentTarget as HTMLElement).focus({ preventScroll: true })
}
function releaseWheel(e: PointerEvent) {
  if (document.activeElement === e.currentTarget) (e.currentTarget as HTMLElement).blur()
}
function onViewLeave() { pointerInView = false; if (brushRing) brushRing.visible = false }
function onGizmoKey(ev: KeyboardEvent) {
  if (!popped.value && !pointerInView) return
  if (viewWrap.value && !acceptsKey(ev, renderer.value?.domElement ?? viewWrap.value)) return
  // Typing a value into a DragNumber must stay typing — 'w' is a character there, not a tool.
  const el = document.activeElement as HTMLElement | null
  const canvas = renderer.value?.domElement
  if (el && el !== canvas && (el.isContentEditable || el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' ||
             el.tagName === 'SELECT')) return
  // The shortcuts sheet: '?' (which needs Shift on most layouts, so it is read before the
  // modifier guard) toggles it, and Esc closes IT rather than the whole viewer — this listener
  // was added before the modal's own Esc handler on the same target, so it runs first.
  if (popped.value && !ev.repeat && !ev.ctrlKey && !ev.metaKey && !ev.altKey && (ev.key === '?' || (ev.key === 'Escape' && helpOpen.value))) {
    ev.preventDefault()
    ev.stopImmediatePropagation()
    helpOpen.value = ev.key === '?' ? !helpOpen.value : false
    return
  }
  if (ev.defaultPrevented || ev.isComposing || helpOpen.value) return
  if (popped.value && !modelIsSplat && ev.key.toLowerCase() === 'p' && !ev.ctrlKey && !ev.altKey && !ev.metaKey) {
    ev.preventDefault()
    ev.stopImmediatePropagation()
    if (!ev.repeat) toggleMaskPaint()
    wake()
    return
  }
  if (maskPaint.value) {
    if (canvas) holdPaintFocus(ev, canvas)
    const action = paintKey(ev, canvas)
    if (action === 'brush' || action === 'eraser') erasing.value = action === 'eraser'
    else if (action === 'smaller' || action === 'larger') {
      brushSize.value = nextBrushSize(brushSize.value, action)
    } else if (action === 'undo') restoreMask(undoMask, redoMask)
    else if (action === 'redo') restoreMask(redoMask, undoMask)
    else return
    ev.preventDefault()
    ev.stopImmediatePropagation()
    wake()
    return
  }
  if (ev.repeat || ev.ctrlKey || ev.altKey || ev.metaKey || ev.shiftKey) return
  const key = (ev.key || '').toLowerCase()
  const mode = GIZMO_KEYS[key]
  if (!mode && key !== 'q') return
  ev.preventDefault()
  ev.stopPropagation()
  if (mode) toggleGizmoMode(mode)
  else toggleGizmoSpace()
  wake()
}

/** Alt down/up toggles pivot editing. Also on window blur: Alt+Tab steals the keyup, and a
 *  stuck pivot mode would silently swallow the next object drag. */
function onAltKey(ev: KeyboardEvent) {
  if (ev.key !== 'Alt' || maskPaint.value) return
  if (!popped.value && !pointerInView) return
  ev.preventDefault() // bare Alt otherwise reaches for the browser menu bar
  setPivotEdit(ev.type === 'keydown')
  wake()
}
function onWindowBlur() { sizing = null; endStroke(); setPivotEdit(false); wake() }

function cleanup() {
  window.removeEventListener('keydown', onGizmoKey, true)
  window.removeEventListener('keydown', onAltKey, true)
  window.removeEventListener('keyup', onAltKey, true)
  window.removeEventListener('blur', onWindowBlur)
  detachFine?.()
  detachGizmoFine?.()
  cancelAnimationFrame(raf)
  // A pending write-back would emit into a node that is being torn down.
  if (writebackTimer) { clearTimeout(writebackTimer); writebackTimer = 0 }
  ro?.disconnect()
  controls?.dispose()
  renderer.value?.domElement.removeEventListener('pointerup', onViewHelperClick)
  viewHelper?.dispose()
  transformControls?.dispose()
  for (const id of [...lightObjs.keys()]) removeLight(id)
  bgTexture?.dispose()
  sceneDepthTexture?.dispose()
  bgDepthMaterial.dispose()
  contactRT?.dispose()
  contactRTBlur?.dispose()
  contactDepthMat?.dispose()
  contactHBlur?.dispose()
  contactVBlur?.dispose()
  envRT?.dispose()
  disposeGhost()
  auxMat.dispose()
  auxFlatMat.dispose()
  peelMat.dispose()
  peelFlatMat.dispose()
  ghostMat.dispose()
  if (model) { disposeModel(model); model = null }
  ;(sparkRenderer as any)?.dispose?.()
  sparkRenderer = null
  renderer.value?.dispose()
  // dispose() leaves the context alive until the browser collects it, and Chrome starts
  // retiring live ones once a page holds too many.
  renderer.value?.forceContextLoss()
  renderer.value = null
}

onMounted(() => {
  const el = host.value!
  // stencil: the object slice marks where the cut surface is the visible one (sliceMark).
  const r = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true, stencil: true })
  r.setPixelRatio(Math.max(window.devicePixelRatio, 2)) // resize() refines this with the canvas zoom
  r.setClearColor(0x000000, 0)
  r.shadowMap.enabled = true
  // VSM, not PCF: PCF honours shadow.radius for directional/spot but IGNORES it for point
  // lights (the cube-shadow path has no radius blur), so a point light's Size did nothing.
  // VSM blurs the shadow map by shadow.radius for EVERY light type, point included.
  r.shadowMap.type = THREE.VSMShadowMap
  // Per-material clipping, not renderer.clippingPlanes: the global one would cut the backdrop
  // quad and the grid too, and the crop is about the model.
  r.localClippingEnabled = true
  el.appendChild(r.domElement)
  renderer.value = r

  // Hold Shift for tenth-speed dragging on every slider in every panel.
  const root = el.closest('.nkd-p3d') as HTMLElement ?? el
  detachFine = attachFineRange(root)
  // Every panel and the viewport live under the root and drags capture the pointer, so these
  // see all the input there is. Capture phase: several handlers stop propagation.
  for (const type of ['pointerdown', 'pointermove', 'pointerup', 'wheel', 'click', 'input', 'change']) {
    root.addEventListener(type, () => wake(), { capture: true, passive: true })
  }
  r.domElement.addEventListener('webglcontextrestored', () => wake())

  initScene()
  controls = new OrbitControls(camera, r.domElement)
  applyBrushControls()
  controls.enableDamping = true
  controls.dampingFactor = 0.12
  // The key light's world position depends on the camera yaw — track it while orbiting.
  controls.addEventListener('change', applyLighting)
  controls.addEventListener('change', () => wake())
  controls.addEventListener('change', syncDolly)
  // Shift = tenth-speed orbit/pan/dolly, the same modifier as every slider and the gizmo. It
  // rides the SAME pointer damping the gizmo uses (see below) — OrbitControls reads clientX/Y
  // out of the event exactly like TransformControls does, so one shadowing covers both.
  controls.addEventListener('start', () => { orbiting = true })
  controls.addEventListener('end', () => { orbiting = false })
  // deserialise() may have restored a locked state before controls existed.
  applyControlsEnabled()

  // Transform gizmo: drag the object in the viewport. r0.18x's TransformControls is a Controls
  // (not an Object3D) — add its getHelper() to the scene, not the control itself.
  // Axis gizmo. OrbitControls.update() re-derives its spherical from the camera's ACTUAL
  // position every frame, so the fly-to writing camera.position/quaternion is not fought by it
  // — no need to disable the controls during the animation.
  viewHelper = new ViewHelper(camera, viewHelperEl(r.domElement))
  r.domElement.addEventListener('pointerup', onViewHelperClick)

  transformControls = new TransformControls(camera, r.domElement)
  // deserialise() can restore a space before this exists (same reason applyControlsEnabled is
  // re-run after the OrbitControls are built), so push the current value in now.
  transformControls.setSpace(gizmoSpace.value)
  transformControls.addEventListener('dragging-changed', (e: any) => {
    gizmoDragging = !!e.value        // don't orbit while dragging a handle
    applyControlsEnabled()           // …without clobbering the camera lock
  })
  // Fine-drag the gizmo by damping the POINTER, never the object.
  //
  // Damping the object's transform in objectChange is the obvious approach and
  // it is WRONG: TransformControlsPlane.updateMatrixWorld does
  // `this.position.copy(this.worldPosition)`, so the plane every offset is
  // measured against follows the object; rotation speed is additionally
  // `20 / distance(object, camera)`. Writing a damped transform therefore moves
  // the ruler that produced it — positive feedback, and the object accelerates
  // off to infinity (reported, then confirmed in the three.js source).
  //
  // Damping the input has no such loop: TransformControls stays completely
  // self-consistent and simply believes the pointer travelled less. Capture
  // phase on the same element it listens to (bubble), so we shadow clientX/Y
  // before getPointer() reads them.
  let realXY: { x: number; y: number } | null = null
  let virtXY: { x: number; y: number } | null = null
  const dampPointer = (e: PointerEvent) => {
    if (!gizmoDragging && !orbiting) { realXY = null; virtXY = null; return }
    if (!realXY || !virtXY) {
      realXY = { x: e.clientX, y: e.clientY }
      virtXY = { x: e.clientX, y: e.clientY }
      return
    }
    const g = isFine() ? FINE_GAIN : 1
    virtXY.x += (e.clientX - realXY.x) * g
    virtXY.y += (e.clientY - realXY.y) * g
    realXY.x = e.clientX
    realXY.y = e.clientY
    if (virtXY.x === e.clientX && virtXY.y === e.clientY) return   // never damped
    const vx = virtXY.x, vy = virtXY.y
    Object.defineProperty(e, 'clientX', { get: () => vx, configurable: true })
    Object.defineProperty(e, 'clientY', { get: () => vy, configurable: true })
  }
  r.domElement.addEventListener('pointermove', dampPointer, true)
  detachGizmoFine = () => r.domElement.removeEventListener('pointermove', dampPointer, true)

  transformControls.addEventListener('objectChange', readbackGizmo)
  transformControls.addEventListener('change', () => wake())
  gizmoHelper = (transformControls as any).getHelper?.() ?? (transformControls as unknown as THREE.Object3D)
  // NOT added to the scene until a gizmo mode is active: the helper's updateMatrixWorld runs
  // on every render regardless of visibility, and with no object attached it throws
  // (undefined.clone()). It joins the scene only in setGizmoMode/gizmoLight.
  transformControls.enabled = false

  ro = new ResizeObserver(() => resize())
  ro.observe(el)
  // Popped out the view's size is DERIVED from the wrapper, so observing only the view would
  // never see the modal being resized — the box that changes is the one above it.
  if (viewWrap.value) ro.observe(viewWrap.value)
  window.addEventListener('keydown', onGizmoKey, true)
  window.addEventListener('keydown', onAltKey, true)
  window.addEventListener('keyup', onAltKey, true)
  window.addEventListener('blur', onWindowBlur)
  resize()
  loop()
})

onBeforeUnmount(cleanup)

/** The node entry moves the container; this only switches the layout and re-fits the canvas.
 *  Two frames of slack: the element has to land in its new parent and be laid out before the
 *  fit can measure anything (a fit against a 0-wide box is the documented NaN/blank trap). */
function setPopped(b: boolean) {
  popped.value = b
  if (!b) {
    // Back on the node there is no button to leave a tool with, so leave them here: a brush
    // or a pin tool left armed would hijack the left button of a view that shows no sign of
    // it. None of the three is serialised state; the crop is, and stays.
    helpOpen.value = false
    if (maskPaint.value) toggleMaskPaint()
    if (pinMode.value) togglePins()
    setGizmoMode('off') // also releases a light or aim-target gizmo
  }
  syncDolly()
  requestAnimationFrame(() => requestAnimationFrame(() => resize()))
}

defineExpose({ capture, loadScene, serialise, deserialise, cleanup, forceResize, setPopped })
</script>

<template>
  <!-- data-capture-wheel + focus: the frontend's own opt-out for Nodes 2.0, which otherwise sends
       every wheel over a node to the graph zoom (only while focus is inside the element). -->
  <div class="nkd-p3d nkd-ui" :class="{ 'nkd-popped': popped }" tabindex="-1" data-capture-wheel="true"
       @pointerenter="claimWheel" @pointerleave="releaseWheel">
    <!-- Modal-first: every control lives in the viewer. On the node there is the live view, the
         button that opens the viewer and one status line — so the node's height is width × aspect
         plus that line, and never moves. The sidebar comes first in the DOM and lands in the
         right-hand grid column. Order is transform, light, depth, occlude, scene. -->
    <div v-if="popped" class="nkd-side">
    <div v-if="objectPanelOpen" class="nkd-card" @pointerdown.stop @wheel.stop>
      <div class="nkd-cardhead"><i class="pi pi-box" />Object
      </div>
      <div class="nkd-panel">
      <div class="nkd-obj">
        <div class="nkd-obj-row">
          <span class="nkd-obj-tag">Mirror</span>
          <button v-for="ax in (['X', 'Y', 'Z'] as const)" :key="ax" class="nkd-gizmo"
                  :class="{ on: mirrorGuide === ax }" @click="setMirrorGuide(ax)"
                  :title="`Show the model's ${ax} = 0 plane as a dotted outline: the plane the bake node's mirror option reflects across. Click again to hide.`">{{ ax }}</button>
        </div>
        <div class="nkd-obj-row">
          <span class="nkd-obj-tag">Pivot</span>
          <select :value="pivotMode" @change="setPivotMode(($event.target as HTMLSelectElement).value as any)">
            <option value="bottom">Bottom</option>
            <option value="center">Center</option>
            <option value="origin">Origin</option>
            <option value="custom">Custom</option>
          </select>
          <button class="nkd-gizmo" @click="resetTransform"
                  title="Reset Pos/Rot/Scale. A hand-placed pivot is kept.">Reset</button>
        </div>
        <div class="nkd-obj-row">
          <span class="nkd-obj-tag"></span>
          <span class="nkd-obj-hint">Hold Alt to move the origin gizmo without the object</span>
        </div>
        <div class="nkd-obj-row">
          <span class="nkd-obj-tag">Pos</span>
          <DragNumber :model-value="objPos.x" :step="0.01" :reset-to="0" @update:model-value="(v: number) => { objPos.x = v; applyObjectTransform() }" />
          <DragNumber :model-value="objPos.y" :step="0.01" :reset-to="0" @update:model-value="(v: number) => { objPos.y = v; applyObjectTransform() }" />
          <DragNumber :model-value="objPos.z" :step="0.01" :reset-to="0" @update:model-value="(v: number) => { objPos.z = v; applyObjectTransform() }" />
        </div>
        <div class="nkd-obj-row">
          <span class="nkd-obj-tag">Rot</span>
          <DragNumber :model-value="objRot.x" :step="0.5" :decimals="1" :reset-to="0" @update:model-value="(v: number) => { objRot.x = v; applyObjectTransform() }" />
          <DragNumber :model-value="objRot.y" :step="0.5" :decimals="1" :reset-to="0" @update:model-value="(v: number) => { objRot.y = v; applyObjectTransform() }" />
          <DragNumber :model-value="objRot.z" :step="0.5" :decimals="1" :reset-to="0" @update:model-value="(v: number) => { objRot.z = v; applyObjectTransform() }" />
        </div>
        <div class="nkd-obj-row">
          <span class="nkd-obj-tag">Scale</span>
          <DragNumber :model-value="objScale" :step="0.005" :min="0.001" :decimals="3" :reset-to="1" @update:model-value="(v: number) => { objScale = v; applyObjectTransform() }" />
        </div>
      </div>
      </div>
    </div>
    <div v-if="lightPanelOpen" class="nkd-card" @pointerdown.stop @wheel.stop>
      <div class="nkd-cardhead"><i class="pi pi-sun" />Light</div>
      <div class="nkd-panel nkd-panel-col">
      <div class="nkd-light-main">
      <div class="nkd-sphere-box">
        <canvas ref="sphereCv" width="92" height="92" class="nkd-sphere" @pointerdown="onSphereDown" />
        <span>{{ lightAz }}° / {{ lightEl }}°</span>
      </div>
      <div class="nkd-sliders">
        <label>Env<input type="range" min="0" max="4" step="0.05" v-model.number="env" @input="applyLighting"><span>{{ env.toFixed(2) }}</span></label>
        <label>Int<input type="range" min="0" max="8" step="0.05" v-model.number="lightInt" @input="applyLighting"><span>{{ lightInt.toFixed(2) }}</span></label>
        <label class="nkd-check">
          <input type="checkbox" v-model="shadows" @change="applyLighting"> Shadows
        </label>
        <label>Soft<input type="range" min="0" max="12" step="0.5" v-model.number="shadowSoft" :disabled="!shadows" @input="applyLighting"><span>{{ shadowSoft }}</span></label>
        <label>Str<input type="range" min="0" max="1" step="0.02" v-model.number="shadowStr" :disabled="!shadows" @input="applyLighting"><span>{{ shadowStr.toFixed(2) }}</span></label>
        <label class="nkd-check">
          <input type="checkbox" v-model="contact"> Contact shadow
        </label>
        <label>Dark<input type="range" min="0" max="1" step="0.02" v-model.number="contactStr" :disabled="!contact"><span>{{ contactStr.toFixed(2) }}</span></label>
        <label>Blur<input type="range" min="0" max="8" step="0.1" v-model.number="contactBlur" :disabled="!contact"><span>{{ contactBlur.toFixed(1) }}</span></label>
        <label title="Height above the object's base that casts, in scene units. A contact is a physical distance: keep it to the few centimetres where soles, blade tips and hems are actually near the ground — anything higher smears its whole outline across the floor.">Slab<input type="range" min="0.005" max="0.5" step="0.005" v-model.number="contactSlab" :disabled="!contact"><span>{{ contactSlab.toFixed(3) }}</span></label>
        <label class="nkd-check" title="For baked/unlit models (Tripo, splat→mesh): move the texture to albedo so the object takes lights and shadows">
          <input type="checkbox" v-model="unbake"> Unbake → relight
        </label>
        <label class="nkd-check" title="Meshes that ship no normals (Hunyuan3D and most mesh exporters) are flat-shaded by the glTF spec — hard facets. This averages them into smooth vertex normals, like a DCC's auto-smooth. Meshes with authored normals are left untouched. Off = the faceted low-poly look.">
          <input type="checkbox" v-model="autoSmooth"> Auto-smooth normals
        </label>
        <label title="Diffuse the surface normals to soften bumpy splat-mesh shading. 0 = original; higher = smoother (and slower — it's a full mesh pass per step). Applied on release. Needs Unbake (lit material) to show.">Smooth<input type="range" min="0" max="200" step="5" v-model.number="smooth" @change="applySmoothNormals()"><span>{{ smooth }}</span></label>
      </div>
      </div>
      <div class="nkd-lights">
        <div class="nkd-obj-row">
          <span class="nkd-obj-tag">Fill</span>
          <button class="nkd-gizmo" @click="addLight()" title="Add a soft fill light">+ Fill light</button>
        </div>
        <div v-for="(l, i) in lights" :key="l.id" class="nkd-light-item">
          <div class="nkd-obj-row">
            <button class="nkd-gizmo" :class="{ on: selectedLightId === l.id }" @click="selectLight(l.id)">Fill {{ i + 1 }}</button>
            <button class="nkd-obj-reset" @click="removeLight(l.id)" title="Delete light"><i class="pi pi-times" /></button>
          </div>
          <template v-if="selectedLightId === l.id">
            <div class="nkd-obj-row">
              <span class="nkd-obj-tag">Pos</span>
              <DragNumber :model-value="l.x" :step="0.05" :reset-to="0" @update:model-value="(v: number) => { l.x = v; applyLightCfg(l) }" />
              <DragNumber :model-value="l.y" :step="0.05" :reset-to="0" @update:model-value="(v: number) => { l.y = v; applyLightCfg(l) }" />
              <DragNumber :model-value="l.z" :step="0.05" :reset-to="0" @update:model-value="(v: number) => { l.z = v; applyLightCfg(l) }" />
              <button class="nkd-gizmo nkd-gizmo-icon" :class="{ on: gizmoLightId === l.id }" @click="gizmoLight(l.id)" title="Move light in the viewport"><i class="pi pi-arrows-alt" /></button>
            </div>
            <div class="nkd-obj-row">
              <span class="nkd-obj-tag">Aim</span>
              <DragNumber :model-value="l.tx" :step="0.05" :reset-to="0" @update:model-value="(v: number) => { l.tx = v; applyLightCfg(l) }" />
              <DragNumber :model-value="l.ty" :step="0.05" :reset-to="0" @update:model-value="(v: number) => { l.ty = v; applyLightCfg(l) }" />
              <DragNumber :model-value="l.tz" :step="0.05" :reset-to="0" @update:model-value="(v: number) => { l.tz = v; applyLightCfg(l) }" />
              <button class="nkd-gizmo nkd-gizmo-icon" :class="{ on: gizmoTargetId === l.id }" @click="gizmoLightTarget(l.id)" title="Move aim target in the viewport"><i class="pi pi-arrows-alt" /></button>
            </div>
            <div class="nkd-sliders">
              <label>Int<input type="range" min="0" max="150" step="1" v-model.number="l.intensity" @input="applyLightCfg(l)"><span>{{ l.intensity.toFixed(0) }}</span></label>
              <label title="Light size — bigger area, softer light and softer shadow">Size<input type="range" min="0" max="12" step="0.1" v-model.number="l.size" @input="applyLightCfg(l)"><span>{{ l.size.toFixed(1) }}</span></label>
            </div>
            <div class="nkd-obj-row">
              <span class="nkd-obj-tag">Color</span>
              <input type="color" class="nkd-color" v-model="l.color" @input="applyLightCfg(l)">
              <label class="nkd-check" style="flex:1 1 0"><input type="checkbox" v-model="l.shadow" @change="applyLightCfg(l)"> Soft shadow</label>
            </div>
          </template>
        </div>
      </div>
      </div>
    </div>
    <div v-if="depthPanelOpen" class="nkd-card" @pointerdown.stop @wheel.stop>
      <div class="nkd-cardhead"><i class="pi pi-sliders-h" />Depth
        <button class="nkd-cardbtn" :class="{ on: autoZ }" @click="toggleAutoZ" :title="hasSceneDepth
          ? 'Keep the range fitted to the injected map against the fSpy ground plane, re-fitting as the camera moves. Off freezes the last fit.'
          : 'Keep the range fitted to the object\'s own distance span, re-fitting as the camera moves. Off freezes the last fit.'">Auto Z</button>
      </div>
      <div class="nkd-panel nkd-panel-col">
      <div class="nkd-obj-row">
        <span class="nkd-obj-tag">{{ autoZ ? 'Offset' : 'Range' }}</span>
        <label class="nkd-barfield" :title="autoZ
          ? 'Padding on the fitted near plane, in scene units. Negative pulls it towards the camera (headroom in front of the object).'
          : 'Scene distance the depth map\'s WHITE stands for. Anything nearer clamps to pure white.'">Near
          <DragNumber :model-value="autoZ ? nearOff : dNearUI" :step="0.02" :min="autoZ ? -1e6 : 0.01"
                      :reset-to="autoZ ? 0 : null" @update:model-value="setDepthNear" />
        </label>
        <label class="nkd-barfield" :title="autoZ
          ? 'Padding on the fitted far plane, in scene units. Positive pushes it away (headroom behind the object).'
          : 'Scene distance the depth map\'s BLACK stands for. Anything farther clamps to pure black.'">Far
          <DragNumber :model-value="autoZ ? farOff : dFarUI" :step="0.1" :min="autoZ ? -1e6 : 0.03"
                      :reset-to="autoZ ? 0 : null" @update:model-value="setDepthFar" />
        </label>
      </div>
      <div class="nkd-obj-row nkd-obj-wrap">
        <label class="nkd-check" title="Show the depth pass itself in the viewport — the exact render the depth output gets">
          <input type="checkbox" v-model="depthView"> Preview
        </label>
        <label class="nkd-check" title="Draw where the near (blue) and far (red) planes cut the ground. The planes themselves would project to the same rectangle at any distance, so the ground line is what actually moves.">
          <input type="checkbox" v-model="showRange"> Range on ground
        </label>
        <label v-if="!hasSceneDepth && !autoZ" class="nkd-check" title="Off: the depth output auto-fits to the model, so its range drifts with every orbit. On: it uses Near/Far above, like the scene-map path.">
          <input type="checkbox" v-model="depthManual"> Manual range
        </label>
        <label class="nkd-check" title="On if your depth map reads FAR as white. This node's own depth output, and most disparity maps, read near as white. Also drives the Occlude band, which keys off the post-invert grey.">
          <input type="checkbox" :checked="depthInvertUI"
                 @change="setDepthInvertUI(($event.target as HTMLInputElement).checked)"> Invert map
        </label>
        <label class="nkd-check nkd-spacesel" title="Which curve turns distance into grey for the OBJECT, so it composites onto your map instead of fighting it. Depth Anything, MiDaS and most monocular estimators emit disparity (grey follows 1/z); pick metric only for a map that is linear in distance. Get it wrong and the object sits at the wrong grey even when its 3D distance is right.">Space
          <select :value="sceneDepthInverseSpace ? 'inv' : 'lin'"
                  @change="setDepthSpace(($event.target as HTMLSelectElement).value === 'inv')">
            <option value="inv">disparity</option>
            <option value="lin">metric</option>
          </select>
        </label>
      </div>
      <div class="nkd-obj-row nkd-depth-info">
        <span>Object at z {{ objZ || '—' }}</span>
        <span v-if="autoZ">Range {{ dNearUI.toFixed(2) }} – {{ dFarUI.toFixed(2) }}</span>
        <span v-if="autoZ && autoErr" class="nkd-depth-warn">Auto Z: {{ autoErr }}</span>
        <span v-if="rangeHint" class="nkd-depth-warn">{{ rangeHint }}</span>
        <span v-else-if="!hasSceneDepth && !depthManual && !autoZ">auto-fit to model — Near/Far unused</span>
      </div>
      </div>
    </div>
    <div v-if="occludePanelOpen" class="nkd-card" @pointerdown.stop @wheel.stop>
      <div class="nkd-cardhead"><i class="pi pi-clone" />Occlude</div>
      <div class="nkd-panel">
      <div class="nkd-sliders">
        <div class="nkd-subhead">Scene — the photo's depth hides the object</div>
        <span v-if="!hasSceneDepth" class="nkd-depth-warn">connect scene_depth to use it</span>
        <template v-else>
        <label class="nkd-check"><input type="checkbox" v-model="occlude"> Occlusion (depth-key matte)</label>
        <label title="Front of the occluding grey band. Near reads as white, so a band ending at 1 keys out the foreground">From<input type="range" min="0" max="1" step="0.01" v-model.number="occFrom" :disabled="!occlude" @input="setOccFrom(occFrom)"><span>{{ occFrom.toFixed(2) }}</span></label>
        <label title="Back of the occluding grey band. Everything between From and To hides the object">To<input type="range" min="0" max="1" step="0.01" v-model.number="occTo" :disabled="!occlude" @input="setOccTo(occTo)"><span>{{ occTo.toFixed(2) }}</span></label>
        <label class="nkd-check"><input type="checkbox" :checked="depthInvertUI" @change="setDepthInvertUI(($event.target as HTMLInputElement).checked)"> Invert depth map</label>
        </template>
        <div class="nkd-subhead" title="Cuts the object in the viewer and in `image`; depth_slice is the cut silhouette. object, mask and depth stay whole.">Object — cut to a band of its own depth</div>
        <label title="Near end of the band. 1 is the object's nearest point, 0 its farthest">Near<input type="range" min="0" max="1" step="0.01" data-default="1" v-model.number="sliceNear" @change="notifyStateChanged()"><span>{{ sliceNear.toFixed(2) }}</span></label>
        <label title="Far end of the band. Near 1 / Far 0 keeps the whole silhouette; 1 / 0.5 only its front half">Far<input type="range" min="0" max="1" step="0.01" data-default="0" v-model.number="sliceFar" @change="notifyStateChanged()"><span>{{ sliceFar.toFixed(2) }}</span></label>
      </div>
      </div>
    </div>
    <div class="nkd-card" @pointerdown.stop>
      <div class="nkd-cardhead"><i class="pi pi-image" />Scene</div>
      <div class="nkd-panel">
        <div class="nkd-obj-row">
          <span class="nkd-obj-tag">Backdrop</span>
          <input type="color" class="nkd-color" :value="bgColor"
                 @input="setBgColor(($event.target as HTMLInputElement).value)"
                 title="Backdrop colour, exported in the image output — it is what shows through the holes of a mesh with alpha (MoGe, DA3). A wired bg_image covers it.">
          <span class="nkd-obj-hint">exported behind the model</span>
        </div>
      </div>
    </div>
    </div>
    <!-- Popped out this is the stage: the export frame is fitted into it LESS the margins below
         (resize() subtracts the same FRAME_MARGIN), so the rulers and the floating groups sit
         around the picture and never on it — what the camera sees is the whole frame. -->
    <div class="nkd-viewwrap" ref="viewWrap" :style="popped ? stagePad : undefined">
      <div class="nkd-framebox" :style="popped && fitW ? { width: fitW + 'px', height: fitH + 'px' } : undefined">
        <div
          ref="host"
          class="nkd-view"
          :style="{ aspectRatio: `${aspect.w} / ${aspect.h}` }"
          @contextmenu.prevent.stop
          @pointerenter="onViewEnter"
          @pointerleave="onViewLeave"
          @pointerdown.capture="onBrushDown"
          @pointermove.capture="onBrushMove"
          @pointerup.capture="onBrushUp"
          @pointercancel.capture="onBrushUp"
          :class="{ 'nkd-painting': maskPaint || pinMode }"
        >
          <canvas ref="pinCanvas" class="nkd-pins" />
        </div>
        <!-- Everything below is a SIBLING of .nkd-view, never a child: its capture-phase brush,
             crop and pin handlers would take the pointer first. -->
        <template v-if="popped">
          <EdgeRuler class="nkd-at-left" vertical side="left" name="Lens" :value="focal" :scale="LENS_RULER"
                     :text="focal.toFixed(1) + ' mm'" :reset-to="defaultFocal" @input="setFocal"
                     :title="hasCamera
                       ? 'Focal length, 35mm-equivalent. A solved camera drives this — the next run puts its lens back.'
                       : 'Focal length in 35mm-equivalent mm (full-frame 36mm back), the same figure the fSpy node solves. Short = wide and exaggerated, long = compressed.'" />
          <EdgeRuler class="nkd-at-right" vertical side="right" name="Dolly" :value="dolly" :scale="DOLLY_RULER"
                     :text="dolly.toFixed(2)" :precision="4" :disabled="camLocked" @input="setDolly"
                     :title="camLocked ? 'Camera locked — unlock to move it'
                                       : 'Distance from the camera to the point it orbits, in scene units. Drag up to pull back, down to move in.'" />
          <EdgeRuler class="nkd-at-bottom" name="Roll" :value="roll" :scale="ROLL_RULER"
                     :text="roll.toFixed(1) + '°'" :reset-to="0" @input="applyRoll"
                     title="Camera roll (dutch angle), in degrees. Tilts the horizon; orbiting keeps it." />
        </template>
        <button v-else class="nkd-ui-pill" @pointerdown.stop @click="emit('popout')"
                title="Open the viewer: every control lives there. Same scene, nothing reloads.">
          <i class="pi pi-window-maximize" /><span>Open Viewer</span>
        </button>
      </div>

      <template v-if="popped">
        <span v-if="status" class="nkd-status nkd-at-status">{{ status }}</span>

        <!-- Left: tools that act on the OBJECT. Top to bottom the first four follow the KEYS: Q W E R. -->
        <div class="nkd-ui-float col nkd-at-l" @pointerdown.stop>
          <button :class="{ on: gizmoSpace === 'local' }" @click="toggleGizmoSpace"
                  :title="(gizmoSpace === 'world'
                    ? 'Gizmo axes: WORLD — click for the object\'s own axes'
                    : 'Gizmo axes: LOCAL, the object\'s own — click for world axes')
                    + ' — Q. Does not affect Scale: three always orients scale to the object.'">
            <i :class="gizmoSpace === 'world' ? 'pi pi-globe' : 'pi pi-box'" />
          </button>
          <button :class="{ on: gizmoMode === 'translate' }" title="Move gizmo — W. Hold Alt to move the origin without the object."
                  @click="toggleGizmoMode('translate')"><i class="pi pi-arrows-alt" /></button>
          <button :class="{ on: gizmoMode === 'rotate' }" title="Rotate gizmo — E. Hold Alt to turn the origin without the object."
                  @click="toggleGizmoMode('rotate')"><i class="pi pi-refresh" /></button>
          <button :class="{ on: gizmoMode === 'scale' }" title="Scale gizmo — R"
                  @click="toggleGizmoMode('scale')"><i class="pi pi-arrow-up-right-and-arrow-down-left-from-center" /></button>
          <span class="nkd-ui-sep" />
          <button :class="{ on: maskPaint }" @click="toggleMaskPaint" :disabled="modelIsSplat"
                  title="Paint a 3D mask (P). B paints, E erases. Alt + left erases, Alt + right resizes, right drag orbits. Exported as paint_mask (this view) and mask3d (for the bake).">
            <i class="pi pi-pencil" />
          </button>
          <button :class="{ on: cropOn }" @click="toggleCrop"
                  title="Crop volume: keep only what is inside the box and hide the rest. Monocular scene models (MoGe, SHARP) throw their background out towards infinity, so the bounding box is enormous and Frame model is useless; cut it away and the framing has something sane to measure. Drag the dots on each face to pull that face in, or shape the box with W move, E rotate and R scale. Changes the rendered outputs, not the geometry on the model output.">
            <i class="pi pi-eraser" />
          </button>
          <button :class="{ on: pinMode }" @click="togglePins"
                  title="Match perspective: click the model to pin a point and drag it to its place in the image. The object stays still and the camera moves. Shift drags finer, right-click on a pin deletes it, right-drag orbits. While there are pins a wired camera is only the starting point.">
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"><path d="M1 6h14M8 6 1 2M8 6 1 14M8 6l7-4M8 6l7 8" /><circle cx="8" cy="6" r="1.6" fill="currentColor" stroke="none" /></svg>
          </button>
          <span class="nkd-ui-sep" />
          <button @click="fitToGround"
                  title="Fit to ground: normalise the scale and drop the model's floor centre on the origin.">
            <i class="pi pi-home" />
          </button>
        </div>

        <!-- The active tool's own options, next to the column that switched it on. -->
        <div v-if="maskPaint || cropOn || pinMode" class="nkd-ui-float nkd-at-bl" @pointerdown.stop>
          <template v-if="maskPaint">
            <button :class="{ on: !erasing }" :aria-pressed="!erasing" @click="erasing = false" title="Brush (B)"><i class="pi pi-pencil" /></button>
            <button :class="{ on: erasing }" :aria-pressed="erasing" @click="erasing = true" title="Eraser (E)"><i class="pi pi-eraser" /></button>
            <label class="nkd-ghostfield" title="Diameter in viewport pixels · [ ] or Alt + right drag">{{ erasing ? 'Eraser' : 'Brush' }}
              <input class="nkd-brush" type="range" min="1" max="400" step="1" v-model.number="brushSize" @change="($event.target as HTMLInputElement).blur()" />
              <span class="nkd-num">{{ brushSize }} px</span>
            </label>
            <button @click="restoreMask(undoMask, redoMask)" title="Undo paint (Ctrl+Z)"><i class="pi pi-undo" /></button>
            <button @click="restoreMask(redoMask, undoMask)" title="Redo paint (Ctrl+Shift+Z)"><i class="pi pi-refresh" /></button>
            <button :disabled="!maskHasPaint" @click="clearMask" title="Clear the 3D mask"><i class="pi pi-times" /></button>
          </template>
          <template v-if="cropOn">
            <button @click="fitCrop" title="Box back to the whole model, upright: the starting point to shrink">
              <i class="pi pi-expand" />
            </button>
            <button @click="resetCropRotation" title="Straighten the box back to the model's axes, leaving it where it is">
              <i class="pi pi-undo" />
            </button>
          </template>
          <template v-if="pinMode">
            <button :class="{ on: pinLens }" @click="pinLens = !pinLens; notifyStateChanged()"
                    :title="`Solve the lens too, from ${PIN_MIN_FOR_LENS} pins on. Off keeps the current focal length.`">
              <i class="pi pi-camera" />
            </button>
            <button :disabled="!pins.length" @click="clearPins" title="Remove every pin. The camera stays where it is.">
              <i class="pi pi-times" />
            </button>
            <button :class="{ on: ghostView }" @click="ghostView = !ghostView; notifyStateChanged()"
                    title="Ghost view: the object see-through with its contours in yellow (outline, parts covering parts, sharp turns), so you can lay its edges on the photo's. Only while pinning; it never reaches the outputs.">
              <i class="pi pi-clone" />
            </button>
            <template v-if="ghostView">
              <button :class="{ on: ghostBack && !modelIsSplatRef }" :disabled="modelIsSplatRef" @click="ghostBack = !ghostBack; notifyStateChanged()"
                      :title="modelIsSplatRef ? 'Hidden contours need a surface to see through: splats have none.' : 'Hidden contours: the edges behind the visible surface, dashed in blue.'">
                <i class="pi pi-eye" />
              </button>
              <label class="nkd-ghostfield" title="How much of the object shows through.">Opacity
                <input type="range" min="0" max="1" step="0.05" data-default="0.35" v-model.number="ghostOpacity" @change="notifyStateChanged()">
                <span class="nkd-num">{{ ghostOpacity.toFixed(2) }}</span>
              </label>
              <label class="nkd-ghostfield" title="Which contours get a line. Low keeps the outline and the strong edges; high adds the subtle turns of the surface. Splats only have outlines and depth steps: they carry no surface to show a crease.">Detail
                <input type="range" min="0" max="1" step="0.05" data-default="0.5" v-model.number="ghostDetail" @change="notifyStateChanged()">
                <span class="nkd-num">{{ ghostDetail.toFixed(2) }}</span>
              </label>
            </template>
          </template>
        </div>

        <!-- Right: what changes how the scene is SHOWN, and the saved viewpoints. -->
        <div class="nkd-ui-float col nkd-at-r" @pointerdown.stop>
          <button :class="{ on: showGrid }" @click="toggleGrid" title="Toggle grid"><i class="pi pi-th-large" /></button>
          <button :class="{ on: floorClip }" @click="setFloorClip(!floorClip); notifyStateChanged()"
                  :title="floorClip ? 'The floor hides what goes through it. Click to show the whole object.'
                                    : 'The whole object shows through the floor. Click to let the floor hide it.'">
            <i class="pi pi-minus" />
          </button>
          <button v-if="hasBgImage" :class="{ on: showBg }" @click="toggleBg"
                  :title="showBg
                    ? 'Backdrop image shown — click to hide it here AND in the export; its colours keep lighting the model'
                    : 'Backdrop image hidden (viewport and export) — it still lights the model. Click to show it'">
            <i :class="showBg ? 'pi pi-image' : 'pi pi-eye-slash'" />
          </button>
          <span class="nkd-ui-sep" />
          <!-- Saved viewpoints. Working on a matched perspective and needing another angle to
               move something is the case this exists for: park the view, go, come back. -->
          <button v-for="(slot, i) in camSlots" :key="i" class="nkd-camslot" :class="{ on: !!slot }"
                  :title="slot
                    ? `Camera ${i + 1} — click to go back to it, Shift+click to overwrite with the current view`
                    : `Camera ${i + 1} is empty — click to save the current view here`"
                  @click="$event.shiftKey ? saveCamSlot(i) : recallCamSlot(i)">{{ i + 1 }}</button>
          <span class="nkd-ui-sep" />
          <button :class="{ on: helpOpen }" @click="helpOpen = !helpOpen" title="Shortcuts — ?">
            <i class="pi pi-question" />
          </button>
        </div>

        <!-- Bottom right: the camera. The lens stays typeable here — a ruler is for feel, and
             matching a plate shot on a 24mm wants the exact number. -->
        <div class="nkd-ui-float nkd-at-br" @pointerdown.stop>
          <label class="nkd-barfield" title="Focal length in 35mm-equivalent mm. Drag to scrub, click to type.">
            <DragNumber :model-value="focal" :step="0.5" :min="2" :max="2000" :decimals="1"
                        :reset-to="defaultFocal" @update:model-value="setFocal" />mm
          </label>
          <span class="nkd-ui-sep" />
          <button :disabled="camLocked" @click="frameModel"
                  :title="camLocked ? 'Camera locked — unlock to reframe' : 'Frame model'">
            <i class="pi pi-expand" />
          </button>
          <button :class="{ on: camLocked }" @click="toggleCamLock"
                  :title="camLocked
                    ? (hasCamera ? 'Camera locked to the solved camera — click to orbit freely'
                                 : 'Camera locked — click to orbit freely')
                    : 'Camera free — click to lock it'">
            <i :class="camLocked ? 'pi pi-lock' : 'pi pi-lock-open'" />
          </button>
        </div>

        <div v-if="helpOpen" class="nkd-ui-help nkd-help" @pointerdown.stop @wheel.stop>
          <div class="nkd-ui-help-head"><b>Shortcuts</b>
            <span><kbd>?</kbd> or <kbd>Esc</kbd> to close</span></div>
          <div class="nkd-ui-help-cols">
            <section v-for="[title, rows] in SHORTCUTS" :key="title">
              <h4>{{ title }}</h4>
              <div v-for="[what, keys, note] in rows" :key="what" class="nkd-ui-help-row">
                <span>{{ what }}</span>
                <span class="nkd-help-keys">
                  <template v-for="(k, i) in keys" :key="k"><i v-if="i">+</i><kbd>{{ k }}</kbd></template>
                  <em v-if="note">{{ note }}</em>
                </span>
              </div>
            </section>
          </div>
        </div>
      </template>
      <div v-else class="nkd-ui-line">
        <span><i class="pi pi-camera" />{{ status || nodeLine }}</span>
        <b>{{ aspect.w }} × {{ aspect.h }}</b>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* No height here on purpose: the node reserves space with the SAME width×aspect formula
   this content resolves to naturally (Sigmas Curve architecture). A height:100% would
   depend on the host chain handing a height down — the link that breaks in the wild. */
.nkd-p3d:focus { outline: none; }
.nkd-p3d { display: flex; flex-direction: column; width: 100%;
  box-sizing: border-box; border: 1px solid #2a2d36; border-radius: 8px; overflow: hidden; }
.nkd-p3d, .nkd-p3d *, .nkd-p3d *::before, .nkd-p3d *::after { box-sizing: border-box; }
.nkd-panel {
  display: flex; align-items: center; gap: 10px;
  padding: 6px; background: #1a1c22; border-bottom: 1px solid #3a3d46; flex: 0 0 auto;
}
.nkd-sphere-box {
  display: flex; flex-direction: column; align-items: center; gap: 1px;
  color: rgba(255, 255, 255, 0.45); font-size: 9px; flex: 0 0 auto;
}
.nkd-sphere { cursor: grab; touch-action: none; }
.nkd-sphere:active { cursor: grabbing; }
.nkd-sliders { flex: 1 1 auto; min-width: 0; display: grid; gap: 2px; }
.nkd-panel label {
  display: flex; align-items: center; gap: 5px;
  color: rgba(255, 255, 255, 0.45); font-size: 10px;
}
.nkd-panel label > span { color: #c8d0e0; min-width: 32px; text-align: right; }
.nkd-panel input[type='range'] { flex: 1 1 auto; min-width: 0; height: 3px; accent-color: #4ab4ff; }
.nkd-panel input[type='range']:disabled { opacity: 0.3; }
.nkd-check { color: #c8d0e0 !important; }
.nkd-obj { flex: 1 1 auto; min-width: 0; display: grid; gap: 3px; }
.nkd-obj-row { display: flex; align-items: center; gap: 5px; }
.nkd-obj-tag { color: rgba(255, 255, 255, 0.45); font-size: 10px; flex: 0 0 34px; }
.nkd-obj-hint { color: rgba(255, 255, 255, 0.35); font-size: 9px; white-space: nowrap; }
.nkd-obj-row select {
  flex: 1 1 0; min-width: 0; width: 0;
  background: #252830; border: 1px solid #3a3d46; border-radius: 4px;
  color: #c8d0e0; font-size: 11px; padding: 2px 5px;
}
.nkd-obj-row select:focus { outline: none; border-color: #4ab4ff; }
/* One row of controls, so it has to survive a narrow node instead of running off the edge. */
.nkd-obj-wrap { flex-wrap: wrap; row-gap: 3px; }
.nkd-spacesel { display: flex; align-items: center; gap: 4px; }
/* The generic rule above makes a select fill its row (width:0; flex:1) — right for the pivot
   picker that owns a row, wrong for one sharing a row with four checkboxes. */
.nkd-obj-row .nkd-spacesel select { flex: 0 0 auto; width: auto; min-width: 74px; }
.nkd-obj-row :deep(.nkd-drag), .nkd-barfield :deep(.nkd-drag) {
  position: relative;
  flex: 1 1 0; min-width: 0; width: 0;
  background: #252830; border: 1px solid #3a3d46; border-radius: 4px;
  color: #c8d0e0; font-size: 11px; padding: 2px 6px; text-align: center;
  cursor: ew-resize; user-select: none; touch-action: none;
}
.nkd-obj-row :deep(.nkd-drag-reset), .nkd-barfield :deep(.nkd-drag-reset) {
  position: absolute; right: 3px; top: 50%; transform: translateY(-50%);
  font-size: 10px; line-height: 1; color: rgba(255, 255, 255, 0.35);
  cursor: pointer; padding: 0 1px;
}
.nkd-obj-row :deep(.nkd-drag-reset:hover), .nkd-barfield :deep(.nkd-drag-reset:hover) { color: #4ab4ff; }
.nkd-obj-row :deep(.nkd-drag:hover), .nkd-barfield :deep(.nkd-drag:hover) { border-color: #4ab4ff; }
.nkd-obj-row :deep(.nkd-drag-edit), .nkd-barfield :deep(.nkd-drag-edit) { cursor: text; user-select: text; text-align: left; }
.nkd-obj-row :deep(.nkd-drag-edit:focus), .nkd-barfield :deep(.nkd-drag-edit:focus) { outline: none; border-color: #4ab4ff; }
/* In the bar there is no column to fill: a fixed, narrow field instead of the panel's 1 1 0. */
.nkd-barfield { display: flex; align-items: center; gap: 4px; flex: 0 0 auto;
  color: rgba(255, 255, 255, 0.45); font-size: 10px; }
.nkd-barfield :deep(.nkd-drag) { flex: 0 0 46px; width: 46px; padding-right: 12px; }
.nkd-obj-reset {
  flex: 0 0 auto; background: #252830; border: 1px solid #3a3d46; border-radius: 4px;
  color: #c8d0e0; font-size: 10px; padding: 2px 8px; cursor: pointer;
}
.nkd-obj-reset:hover { border-color: #4ab4ff; }
.nkd-gizmo {
  flex: 1 1 0; min-width: 0; background: #252830; border: 1px solid #3a3d46;
  border-radius: 4px; color: #c8d0e0; font-size: 10px; padding: 2px 4px; cursor: pointer;
}
.nkd-gizmo:hover { border-color: #4ab4ff; }
.nkd-gizmo.on { border-color: #4ab4ff; color: #4ab4ff; }
.nkd-gizmo-icon { flex: 0 0 auto; width: 26px; }
.nkd-depth-info { color: rgba(255, 255, 255, 0.45); font-size: 10px; gap: 10px; }
.nkd-depth-warn { color: #ffd166; }
.nkd-subhead { font-size: 11px; opacity: 0.7; margin-top: 4px; border-bottom: 1px solid var(--border-color, #444); }
/* Light rig: the panel goes column so the extra-lights list sits under the key controls. */
.nkd-panel-col { flex-direction: column; align-items: stretch; }
.nkd-light-main { display: flex; align-items: center; gap: 10px; width: 100%; }
.nkd-lights { display: grid; gap: 4px; width: 100%;
  border-top: 1px solid #3a3d46; padding-top: 6px; margin-top: 2px; }
.nkd-light-item { display: grid; gap: 3px; border: 1px solid #2a2d36; border-radius: 4px; padding: 4px; }
.nkd-light-item .nkd-obj-tag { text-transform: capitalize; }
.nkd-color { width: 28px; height: 20px; padding: 0; flex: 0 0 auto;
  border: 1px solid #3a3d46; border-radius: 4px; background: #252830; cursor: pointer; }
/* aspect-ratio (bound inline, from the width/height widgets) gives the box a real height
   from CSS alone — width in, height out, same formula the node reserves with. Deriving it
   from the canvas instead (height:auto) feeds the canvas's own attributes back into
   layout: a first frame sized 1x1 before the element has a width renders a giant square. */
.nkd-view { position: relative; width: 100%; flex: 0 0 auto; overflow: hidden; background: #111318; font-size: 0; }
.nkd-pins { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; z-index: 2; }
.nkd-view :deep(canvas) { width: 100%; height: 100%; display: block; }
.nkd-brush { width: 72px; height: 14px; margin: 0 2px; accent-color: #4ab4ff; }
.nkd-view.nkd-painting { cursor: crosshair; }
.nkd-ghostfield { display: flex; align-items: center; gap: 3px; font-size: 10px; color: #8a93a6; }
.nkd-ghostfield input { width: 56px; height: 14px; margin: 0; accent-color: #ffd900; }
/* Every slider says its number: a track with no value is a guess. */
.nkd-ghostfield .nkd-num { min-width: 30px; text-align: right; color: #dcdce0; font-variant-numeric: tabular-nums; }

/* ── The look: floating parts are round, borderless and 86% opaque, sitting around the frame.
   Shape language after nomadoor's Panorama Studio (MIT); colours are this pack's own. ── */
.nkd-viewwrap { position: relative; display: flex; flex-direction: column; }
.nkd-framebox { position: relative; width: 100%; flex: 0 0 auto; }
.nkd-status { color: #ffd166; font-size: 10px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* On the node: the pill over the picture's bottom centre, one status line under it. */
/* A narrow node keeps the button and drops its label. */
@container (max-width: 190px) { .nkd-ui-pill { width: 30px; padding: 0; justify-content: center; } .nkd-ui-pill span { display: none; } }
.nkd-viewwrap { container-type: inline-size; }

/* ── Popped out: stage on the left, every panel as a card in the sidebar on the right ── */
.nkd-popped {
  display: grid; height: 100%; min-height: 0; border: 0; border-radius: 0;
  grid-template-columns: minmax(0, 1fr) 320px; grid-template-rows: minmax(0, 1fr);
}
.nkd-popped .nkd-side {
  grid-column: 2; grid-row: 1; min-height: 0; overflow-y: auto;
  background: #1a1c22; border-left: 1px solid #2a2d36;
  padding: 8px; display: flex; flex-direction: column; gap: 8px;
}
.nkd-popped .nkd-viewwrap {
  grid-column: 1; grid-row: 1; min-width: 0; min-height: 0; background: #08090b;
  align-items: center; justify-content: center; container-type: normal;
}
.nkd-popped .nkd-framebox { outline: 1px solid rgba(255, 255, 255, 0.3); }
.nkd-popped .nkd-view { height: 100%; }
.nkd-card { background: #202229; border-radius: 12px; flex: 0 0 auto; }
.nkd-cardhead { display: flex; align-items: center; gap: 7px; padding: 9px 12px 2px;
  color: #fff; font: 600 12px/1 system-ui, sans-serif; }
.nkd-cardhead .pi { color: #8a93a6; font-size: 12px; }
.nkd-cardbtn { margin-left: auto; border: 0; border-radius: 999px; background: #2c2e36; color: #c8d0e0;
  font-size: 10px; padding: 3px 10px; cursor: pointer; }
.nkd-cardbtn:hover { background: #3a3d48; color: #fff; }
.nkd-cardbtn.on, .nkd-cardbtn.on:hover { background: #4ab4ff; color: #0c0d10; }

/* ── Sidebar: one rhythm for every card. a 4/8 grid: 24px fields, 20px slider rows, 4px between rows, 8px between blocks, one label column, 11px type,
   fields and buttons the same height and shape — so the eye reads down a column, not across
   five different control sizes. Everything is scoped to .nkd-side: the node has none of it. ── */
.nkd-side { --row: 24px; --lab: 54px; --fill: #2c2e36; --fill-hi: #3a3d48; --dim: #9aa1b2; --fg: #dcdce0;
  overflow-x: hidden; font: 11px/1.2 system-ui, sans-serif; }
.nkd-card .nkd-panel { background: none; border: 0; padding: 10px 12px 12px;
  flex-direction: column; align-items: stretch; gap: 8px; }
.nkd-side .nkd-cardhead { padding: 11px 12px 0; font-size: 13px; min-height: 22px; }
.nkd-side .nkd-cardbtn { height: 22px; padding: 0 12px; font-size: 11px; }
/* minmax(0, 1fr): an `auto` track sizes to its widest row and pushed the sliders out of the card. */
.nkd-side .nkd-obj, .nkd-side .nkd-sliders, .nkd-side .nkd-lights { gap: 4px; grid-template-columns: minmax(0, 1fr); }
.nkd-side .nkd-obj-row { gap: 4px; min-height: var(--row); }
.nkd-side .nkd-obj-tag { flex: 0 0 var(--lab); font-size: 11px; color: var(--dim); }
.nkd-side .nkd-obj-hint { font-size: 10px; color: #6f7686; white-space: normal; line-height: 1.3; }
.nkd-side .nkd-panel label { font-size: 11px; color: var(--dim); gap: 6px; min-height: 20px; }
.nkd-side .nkd-panel label > span { color: var(--fg); min-width: 0; text-align: right; font-variant-numeric: tabular-nums; }
/* A slider row is label · track · value on the SAME three columns in every card. The bare text
   node of the label is the first grid item, which is what lines the tracks up. */
.nkd-side .nkd-sliders > label:not(.nkd-check) {
  display: grid; grid-template-columns: var(--lab) minmax(0, 1fr) 34px; align-items: center; column-gap: 6px; }
.nkd-side .nkd-check { gap: 8px; cursor: pointer; }
.nkd-side input[type='checkbox'] { width: 14px; height: 14px; margin: 0; flex: 0 0 auto; accent-color: #4ab4ff; cursor: pointer; }
/* Fields, buttons and selects: one height, one fill, no outline until they are being edited. */
.nkd-side .nkd-obj-row :deep(.nkd-drag), .nkd-side .nkd-barfield :deep(.nkd-drag) {
  height: var(--row); line-height: calc(var(--row) - 2px); padding: 0 8px; border: 1px solid transparent; border-radius: 6px;
  background: var(--fill); color: var(--fg); font-size: 11px; font-variant-numeric: tabular-nums; }
.nkd-side .nkd-obj-row :deep(.nkd-drag:hover), .nkd-side .nkd-barfield :deep(.nkd-drag:hover) { background: var(--fill-hi); border-color: transparent; }
.nkd-side .nkd-obj-row :deep(.nkd-drag-edit:focus), .nkd-side .nkd-barfield :deep(.nkd-drag-edit:focus) { border-color: #4ab4ff; background: #17181d; }
.nkd-side :deep(.nkd-drag-reset) { font-size: 9px; right: 5px; color: #6f7686; }
.nkd-side .nkd-barfield { flex: 1 1 0; min-width: 0; gap: 6px; color: var(--dim); font-size: 11px; }
.nkd-side .nkd-barfield :deep(.nkd-drag) { flex: 1 1 0; width: auto; min-width: 0; }
.nkd-side .nkd-gizmo, .nkd-side .nkd-obj-reset, .nkd-side .nkd-obj-row select {
  height: var(--row); border: 0; border-radius: 6px; background: var(--fill); color: var(--fg); font-size: 11px; padding: 0 8px; }
.nkd-side .nkd-gizmo:hover, .nkd-side .nkd-obj-reset:hover, .nkd-side .nkd-obj-row select:hover { background: var(--fill-hi); }
.nkd-side .nkd-gizmo.on { background: #4ab4ff; color: #0c0d10; }
.nkd-side .nkd-gizmo-icon, .nkd-side .nkd-obj-reset { flex: 0 0 var(--row); width: var(--row); padding: 0; }
.nkd-side button .pi { font-size: 10px; }
.nkd-side .nkd-color { width: 34px; height: var(--row); border: 0; border-radius: 6px; background: var(--fill); padding: 2px; }
/* Sliders: a thin neutral track and a small thumb, instead of the browser's fat blue one. */
.nkd-side input[type='range'] { -webkit-appearance: none; appearance: none; height: 16px; margin: 0; background: transparent; cursor: pointer; }
.nkd-side input[type='range']::-webkit-slider-runnable-track { height: 4px; border-radius: 2px; background: #3a3d48; }
.nkd-side input[type='range']::-webkit-slider-thumb { -webkit-appearance: none; width: 12px; height: 12px; margin-top: -4px;
  border-radius: 50%; background: #c8d0e0; border: 0; }
.nkd-side input[type='range']:hover::-webkit-slider-thumb { background: #fff; }
.nkd-side input[type='range']::-moz-range-track { height: 4px; border-radius: 2px; background: #3a3d48; }
.nkd-side input[type='range']::-moz-range-thumb { width: 12px; height: 12px; border-radius: 50%; background: #c8d0e0; border: 0; }
.nkd-side input[type='range']:disabled { opacity: 0.3; cursor: default; }
/* Light: the direction ball on its own line, the sliders the card's full width under it. */
.nkd-side .nkd-light-main { flex-direction: column; align-items: stretch; gap: 8px; }
.nkd-side .nkd-sphere-box { align-self: center; font-size: 10px; gap: 4px; color: var(--dim); }
.nkd-side .nkd-lights { border-top: 1px solid #2f313a; padding-top: 10px; margin-top: 2px; }
.nkd-side .nkd-light-item { border: 0; border-radius: 8px; background: #262830; padding: 8px; gap: 4px; }
/* Depth: the toggles in two even columns rather than a ragged wrapped line. */
.nkd-side .nkd-obj-wrap { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 4px 8px; }
.nkd-side .nkd-depth-info { flex-direction: column; align-items: flex-start; gap: 3px; font-size: 10px; color: #6f7686; min-height: 0; }
.nkd-side .nkd-subhead { font-size: 10px; letter-spacing: 0.04em; text-transform: uppercase; color: #6f7686;
  opacity: 1; border: 0; margin-top: 8px; }
.nkd-side .nkd-subhead:first-child { margin-top: 0; }

/* Floating groups. */
/* The floats, the pill, the status line and the shortcuts sheet are the shared kit's
   (.nkd-ui-*, nkd_modal.ts). Only what is this viewer's own is styled here. */
/* Slots carry a digit, not an icon. */
.nkd-ui-float button.nkd-camslot { font: 600 11px/1 system-ui, sans-serif; }
.nkd-ui-float button.nkd-camslot.on { background: rgba(74, 180, 255, 0.22); color: #4ab4ff; }
.nkd-at-l { left: 14px; top: 50%; transform: translateY(-50%); }
.nkd-at-r { right: 14px; top: 50%; transform: translateY(-50%); }
.nkd-at-br { right: 14px; bottom: 14px; padding-left: 12px; }
.nkd-at-bl { left: 14px; bottom: 14px; padding: 5px 8px; gap: 4px; }
.nkd-at-status { position: absolute; left: 16px; top: 10px; right: 16px; font-size: 11px; }
.nkd-ui-float .nkd-barfield { color: #c8d0e0; font-size: 11px; }
.nkd-ui-float .nkd-barfield :deep(.nkd-drag) { background: transparent; border-color: transparent; color: #fff;
  font-weight: 600; flex: 0 0 58px; width: 58px; }
.nkd-ui-float .nkd-barfield :deep(.nkd-drag:hover) { border-color: rgba(255, 255, 255, 0.25); }

/* The rulers ride on the frame's edges, in the stage margins. */
.nkd-at-left { right: calc(100% + 14px); top: 50%; height: min(240px, calc(100% - 110px)); transform: translateY(-50%); }
.nkd-at-right { left: calc(100% + 14px); top: 50%; height: min(240px, calc(100% - 110px)); transform: translateY(-50%); }
.nkd-at-bottom { top: calc(100% + 10px); left: 50%; width: min(320px, calc(100% - 190px)); transform: translateX(-50%); }

/* Shortcuts sheet: over the stage, the right column stays reachable to close it. */
.nkd-help { inset: 14px 66px 14px 14px; }
.nkd-help-keys i, .nkd-help-keys em { font-style: normal; }
</style>
