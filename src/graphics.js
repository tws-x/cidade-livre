import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

// Do mais leve ao mais bonito. "post" liga o pós-processamento (brilho, sombra de contato).
// "Mínimo" é para TV e máquinas fracas: sem sombra, sem relevo nas texturas e vendo menos longe.
export const PRESETS = [
  { name: 'Mínimo', height: 720, shadow: 0, post: false, lite: true },
  { name: 'Baixo', ratio: () => 0.75, shadow: 1024, post: false },
  { name: 'Médio', ratio: (dpr) => Math.min(dpr, 1), shadow: 2048, post: false },
  { name: 'Alto', ratio: (dpr) => Math.min(dpr, 1.25), shadow: 2048, post: true, bloom: true, msaa: 4 },
  { name: 'Ultra', ratio: (dpr) => Math.min(dpr, 2), shadow: 4096, post: true, bloom: true, msaa: 4, ao: true },
];

const LITE_KEYS = ['name', 'color', 'map', 'vertexColors', 'emissive', 'emissiveMap', 'emissiveIntensity', 'transparent', 'opacity', 'alphaTest', 'side', 'depthWrite', 'depthTest', 'fog', 'polygonOffset', 'polygonOffsetFactor', 'polygonOffsetUnits', 'blending', 'flatShading'];

function toLambert(m) {
  const l = new THREE.MeshLambertMaterial();
  for (const k of LITE_KEYS) {
    const v = m[k];
    if (v === undefined) continue;
    if (v?.isColor) l[k].copy(v);
    else l[k] = v;
  }
  // Metal escuro (vidro, cromado) refletia o céu; sem reflexo ele clareia um pouco para não virar breu
  if ((m.metalness > 0.4 || m.isMeshPhysicalMaterial) && !m.map) l.color.lerp(new THREE.Color('#b4c2d0'), 0.3);
  // Manchas do asfalto/gramado (addMacroVariation) também funcionam no Lambert
  if (m.onBeforeCompile && m.customProgramCacheKey) {
    l.onBeforeCompile = m.onBeforeCompile;
    l.customProgramCacheKey = () => `lite-${m.customProgramCacheKey()}`;
  }
  return l;
}

export class Graphics {
  constructor() {
    const r = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    r.toneMapping = THREE.ACESFilmicToneMapping;
    r.toneMappingExposure = 1.0;
    r.shadowMap.enabled = true;
    r.shadowMap.type = THREE.PCFSoftShadowMap;
    document.body.prepend(r.domElement);
    this.renderer = r;
    this.composer = null;
    this.level = 2; // Médio: o Alto e o Ultra ficam para quem tem placa de vídeo boa
    this.onApply = null; // main.js ajusta distância de visão e pedestres no modo Mínimo
    this.auto = true; // desce a qualidade sozinho se o FPS ficar baixo
    this.fps = 60;
    this.frames = 0;
    this.elapsed = 0;
    this.slowSeconds = 0;
    this.grace = 6; // ignora os primeiros segundos (shaders compilando)
  }

  setup(scene, camera, sun) {
    this.scene = scene;
    this.camera = camera;
    this.sun = sun;
    this.apply(this.level);
    addEventListener('resize', () => this.resize());
  }

  apply(level) {
    this.level = level;
    const p = PRESETS[level];
    const r = this.renderer;
    // "height": resolução interna fixa (720 linhas), independente de como o navegador da TV mede a tela
    r.setPixelRatio(p.height ? Math.min(devicePixelRatio, p.height / innerHeight) : p.ratio(devicePixelRatio));
    r.setSize(innerWidth, innerHeight);

    this.sun.castShadow = p.shadow > 0;
    if (p.shadow) this.sun.shadow.mapSize.set(p.shadow, p.shadow);
    if (this.sun.shadow.map) {
      this.sun.shadow.map.dispose();
      this.sun.shadow.map = null;
    }
    this.setLiteMaterials(!!p.lite);
    this.onApply?.(p);

    this.composer?.dispose();
    this.composer = null;
    if (p.post) {
      const target = new THREE.WebGLRenderTarget(innerWidth, innerHeight, { type: THREE.HalfFloatType, samples: p.msaa });
      const c = new EffectComposer(r, target);
      c.addPass(new RenderPass(this.scene, this.camera));
      if (p.ao) {
        const ao = new GTAOPass(this.scene, this.camera, innerWidth, innerHeight);
        ao.updateGtaoMaterial({ radius: 2.5, thickness: 2, distanceFallOff: 1, scale: 1.2 });
        c.addPass(ao);
      }
      if (p.bloom) c.addPass(new UnrealBloomPass(new THREE.Vector2(innerWidth / 2, innerHeight / 2), 0.35, 0.55, 0.92));
      c.addPass(new OutputPass());
      c.setSize(innerWidth, innerHeight);
      this.composer = c;
    }
    return p.name;
  }

  // No Mínimo os materiais PBR (reflexo do céu em cada pixel) viram Lambert, bem mais baratos.
  // O original fica guardado na malha para voltar; a cópia acompanha brilho e cor do original.
  setLiteMaterials(on) {
    if (this.liteOn === on) return;
    this.liteOn = on;
    const cache = this.liteCache ?? (this.liteCache = new Map());
    this.liteSync = [];
    this.scene.traverse((o) => {
      if (!o.isMesh) return;
      if (on) {
        const full = o.userData.fullMaterial ?? o.material;
        if (Array.isArray(full)) return;
        if (!full.isMeshStandardMaterial) return;
        o.userData.fullMaterial = full;
        let lite = cache.get(full);
        if (!lite) {
          lite = toLambert(full);
          cache.set(full, lite);
        }
        o.material = lite;
        this.liteSync.push([full, lite]);
      } else if (o.userData.fullMaterial) {
        o.material = o.userData.fullMaterial;
      }
    });
  }

  // Para o painel de diagnóstico (tecla I / 5): o que a máquina está realmente fazendo
  describe() {
    const r = this.renderer;
    const gl = r.getContext();
    if (!this.gpu) {
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      this.gpu = String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)).slice(0, 60);
    }
    const info = r.info.render;
    return [
      `FPS ${this.fps.toFixed(0)} · gráfico ${PRESETS[this.level].name}${this.auto ? ' (auto)' : ''}`,
      `imagem ${r.domElement.width}×${r.domElement.height} · tela ${innerWidth}×${innerHeight} @${devicePixelRatio}x`,
      `${info.calls} desenhos · ${Math.round(info.triangles / 1000)} mil triângulos`,
      `${gl instanceof WebGL2RenderingContext ? 'WebGL 2' : 'WebGL 1'} · ${this.gpu}`,
    ].join('\n');
  }

  // Tecla G: próxima qualidade (e o jogador passa a mandar, sem ajuste automático)
  cycle() {
    this.auto = false;
    return this.apply((this.level + 1) % PRESETS.length);
  }

  resize() {
    this.camera.aspect = innerWidth / innerHeight;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(innerWidth, innerHeight);
    this.composer?.setSize(innerWidth, innerHeight);
  }

  render() {
    if (this.liteOn) {
      // freio aceso, janelas à noite etc. mudam no material original
      for (const [full, lite] of this.liteSync) {
        lite.color.copy(full.color);
        lite.emissive.copy(full.emissive);
        lite.emissiveIntensity = full.emissiveIntensity;
        lite.opacity = full.opacity;
      }
    }
    if (this.composer) this.composer.render();
    else this.renderer.render(this.scene, this.camera);
  }

  // Mede o FPS real; devolve um aviso quando baixa a qualidade sozinho
  monitor(realDt) {
    this.frames++;
    this.elapsed += realDt;
    if (this.elapsed < 1) return null;
    this.fps = this.frames / this.elapsed;
    this.frames = 0;
    this.elapsed = 0;
    if (this.grace > 0) {
      this.grace--;
      return null;
    }
    if (!this.auto || this.level === 0) return null;
    this.slowSeconds = this.fps < 35 ? this.slowSeconds + 1 : 0;
    if (this.slowSeconds < 4) return null;
    this.slowSeconds = 0;
    this.grace = 3;
    return `Gráficos: ${this.apply(this.level - 1)} (FPS baixo)`;
  }
}
