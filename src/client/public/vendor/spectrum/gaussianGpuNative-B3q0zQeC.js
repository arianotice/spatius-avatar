import{P as G,M as p}from"./runtime.js";const K=`// 原生 SMPL-X 的高斯外观 compute pass。
//
//   * 输入 meshVertices 是 canonical（未蒙皮）顶点，meshTransforms 是逐顶点 3×4；
//     绑定方式（uniforms.params.y，与内核 binding_mode 一致）：
//       0 blend      先分别插值 v̄ = Σ wᵢvᵢ、T̄ = Σ wᵢTᵢ，surface = T̄·[v̄,1]，旋转 R̄
//       1 tri_frame  surface = Σ wᵢ(Tᵢ·[vᵢ,1])，旋转 = 三角形刚体旋转 F_posed·F_canonᵀ
//     两种都是 center = surface + R·dmu + translation，高斯旋转 = R·静态旋转
//   * dmu / rot / scale / opacity / RGB 全部已解码，直接用；无法线、无背面衰减、无 SH
//   * 输出契约与 FLAME 管线一致：13 float/点（position[3] + RGB[3] + opacity[1] + covariance[6]）
//
// 静态输入两份，都由私有解码器（private_basis.cpp 的 pbx_gpu_*）给出，这里只按排布读：
//   bindingData   随角色：前 FACE_VALUE_COUNT 个是三角形顶点号，
//                 之后每个高斯 4 slot：[0] triangleId(u32) [1..3] bary
//   appearance    角色，每个高斯 14 slot：
//                 [0..2] dmu [3..6] rot(wxyz) [7..9] scale [10] opacity [11..13] RGB
//
// 面部颜色动态基【本地临时】（params.w = 1 时）：faceColorIndex[g] 给出高斯 g 在基里的行 m，
//   color = sigmoid(logit[m] + bound(Σ_k W[m, c, k] · u_k))，u = [内核逐帧算的 K 个面部特征 ; 宿主接上的 E 个情绪权重]
//   （uniforms.features，情绪列见 unified/emotionColor.ts；W 已按 [M, 3, K+E] 交错好，这里只按 params.z 循环）；
//   没有基的高斯（行号 0xFFFFFFFF）用 appearance 的静态颜色。与算法侧 basis_terms 一致。
// 眼窝平滑（bounds.z = 1 时）：带基的高斯 m 用 (1 − α_m)·u + α_m·ū 代替 u，ū 是宿主在时间上平滑过的
//   特征（uniforms.smoothedFeatures），α_m 存在 faceColorLogit 的 M×3 个 logit 之后（偏移 bounds.w），
//   不另占绑定：存储缓冲默认每个阶段最多 8 个。《客户端渲染说明》§4.2。
// GA 绑定【本地临时】（gaLayout.x = 1 时，只在 tri_frame 分支）：gw = 1 的高斯（位图在 bindingData 的 gaLayout.z 起），
//   R_pose = F(P)·F(C)ᵀ，R_ga = F(P)·F_refᵀ，s = n′(C)·n′_ref / a_ref²，u = clamp((s − area_lo)/(area_hi − area_lo), 0, 1)，
//   w = u²(3 − 2u)，ρ = clamp(k(P)/k_ref, rho_min, rho_max)，R = nlerp(R_pose, R_ga, w)，ρ_eff = 1 + w(ρ − 1)；
//   中心 = surface + R·(ρ_eff·dmu)，朝向 = R·静态旋转，尺寸 = ρ_eff·scale。参考表（F_ref / s 向量 / k_ref / flags，
//   每个三角形 GA_TRIANGLE_STRIDE 个 word）接在 bindingData 的 gaLayout.y 起，按三角形号下标（unified/gaBinding.ts）。
//   gw = 0 的高斯不进这一支，与 tri_frame 逐式相同。
// 牙齿门控（teethLayout.x = 1 时，12-03，出片 teeth_gate.py）：位图（bindingData 的 teethLayout.y 起）置位的高斯
//   不透明度 × teeth.x（宿主按内唇张开面积逐帧算的门控值，unified/privateTeethGate.ts），其余高斯不变。
// 胸腔呼吸层（chestLayout.x = 1 时，交接文档 §5.3，出片 chest_layer3.py）：
//   顶点静止位移表 disp[15114 × 3]（bindingData 的 chestLayout.y 起）与逐高斯淡出 fade[N]（chestLayout.z 起），
//   Δμ_g = teeth.y × fade_g × Σ_j bary[g,j] × (R_{v_j} · disp[v_j])，其中 R_{v_j} 为 meshTransforms 的 3×3（不归一化）。

struct Uniforms {
  translation: vec4f,
  // x = 高斯数，y = 绑定方式（0 blend / 1 tri_frame），z = 颜色输入数 K + E（没有情绪列时 E = 0），w = 是否启用颜色基
  params: vec4u,
  // x = color_bound，y = color_dim_bound（> 0 才限幅），z = 是否启用眼窝平滑，
  // w = 眼窝 α 在 faceColorLogit 里的起始下标（= M × 3）
  bounds: vec4f,
  // 颜色输入 u，前 K + E 个有效
  features: array<vec4f, 8>,
  // 时间上平滑过的 ū（眼窝平滑用，情绪项一起平滑），前 K + E 个有效
  smoothedFeatures: array<vec4f, 8>,
  // GA 绑定【本地临时】：x area_lo，y area_hi，z rho_min，w rho_max
  ga: vec4f,
  // x = 是否启用 GA，y = 参考表在 bindingData 里的起点，z = gw 位图的起点，w 不用
  gaLayout: vec4u,
  // 牙齿门控与胸腔呼吸：x = 本帧牙齿门控值，y = 本帧胸腔呼吸标量 breath ∈ [0, 2.8]，zw 不用
  teeth: vec4f,
  // x = 是否启用牙齿门控，y = 牙齿位图在 bindingData 里的起点，zw 不用
  teethLayout: vec4u,
  // x = 是否启用胸腔层，y = 顶点位移表在 bindingData 里的起点（15114 × 3），z = 逐高斯淡出表起点（N），w 不用
  chestLayout: vec4u,
}

@group(0) @binding(0) var<uniform> uniforms: Uniforms;
@group(0) @binding(1) var<storage, read> bindingData: array<u32>;
@group(0) @binding(2) var<storage, read> meshVertices: array<f32>;
@group(0) @binding(3) var<storage, read> meshTransforms: array<f32>;
@group(0) @binding(4) var<storage, read_write> packedGaussians: array<f32>;
@group(0) @binding(5) var<storage, read> appearance: array<f32>;
@group(0) @binding(6) var<storage, read> faceColorIndex: array<u32>;
@group(0) @binding(7) var<storage, read> faceColorWeights: array<f32>;
@group(0) @binding(8) var<storage, read> faceColorLogit: array<f32>;

const FACE_VALUE_COUNT: u32 = 87447u;
const BINDING_STRIDE: u32 = 4u;
const APPEARANCE_STRIDE: u32 = 14u;
const PACKED_STRIDE: u32 = 13u;
// GA 参考表【本地临时】，须与 unified/constants.ts 一致
const GA_TRIANGLE_STRIDE: u32 = 14u;
const GA_REFERENCE_FRAME: u32 = 1u;
const GA_REFERENCE_AREA: u32 = 2u;
const GA_REFERENCE_SCALE: u32 = 4u;

fn bindingValue(offset: u32) -> f32 {
  return bitcast<f32>(bindingData[offset]);
}

fn quaternionToMatrix(q: vec4f) -> array<f32, 9> {
  let w = q.x;
  let x = q.y;
  let y = q.z;
  let z = q.w;
  let twoS = 2.0 / max(dot(q, q), 1e-12);
  return array<f32, 9>(
    1.0 - twoS * (y * y + z * z),
    twoS * (x * y - z * w),
    twoS * (x * z + y * w),
    twoS * (x * y + z * w),
    1.0 - twoS * (x * x + z * z),
    twoS * (y * z - x * w),
    twoS * (x * z - y * w),
    twoS * (y * z + x * w),
    1.0 - twoS * (x * x + y * y),
  );
}

fn multiply3(left: array<f32, 9>, right: array<f32, 9>) -> array<f32, 9> {
  var output: array<f32, 9>;
  for (var row = 0u; row < 3u; row += 1u) {
    for (var column = 0u; column < 3u; column += 1u) {
      output[row * 3u + column] =
        left[row * 3u] * right[column] +
        left[row * 3u + 1u] * right[3u + column] +
        left[row * 3u + 2u] * right[6u + column];
    }
  }
  return output;
}

fn matrixToQuaternion(matrix: array<f32, 9>) -> vec4f {
  let qAbs = vec4f(
    sqrt(max(1.0 + matrix[0] + matrix[4] + matrix[8], 0.0)),
    sqrt(max(1.0 + matrix[0] - matrix[4] - matrix[8], 0.0)),
    sqrt(max(1.0 - matrix[0] + matrix[4] - matrix[8], 0.0)),
    sqrt(max(1.0 - matrix[0] - matrix[4] + matrix[8], 0.0)),
  );
  var best = 0u;
  if (qAbs.y > qAbs[best]) { best = 1u; }
  if (qAbs.z > qAbs[best]) { best = 2u; }
  if (qAbs.w > qAbs[best]) { best = 3u; }
  var candidate: vec4f;
  if (best == 0u) {
    candidate = vec4f(qAbs.x * qAbs.x, matrix[7] - matrix[5], matrix[2] - matrix[6], matrix[3] - matrix[1]);
  } else if (best == 1u) {
    candidate = vec4f(matrix[7] - matrix[5], qAbs.y * qAbs.y, matrix[3] + matrix[1], matrix[2] + matrix[6]);
  } else if (best == 2u) {
    candidate = vec4f(matrix[2] - matrix[6], matrix[3] + matrix[1], qAbs.z * qAbs.z, matrix[5] + matrix[7]);
  } else {
    candidate = vec4f(matrix[3] - matrix[1], matrix[2] + matrix[6], matrix[5] + matrix[7], qAbs.w * qAbs.w);
  }
  return normalize(candidate / (2.0 * max(qAbs[best], 0.1)));
}

fn covariance(scale: vec3f, quaternion: vec4f) -> array<f32, 6> {
  let r = quaternionToMatrix(quaternion);
  let s2 = scale * scale;
  return array<f32, 6>(
    r[0] * r[0] * s2.x + r[1] * r[1] * s2.y + r[2] * r[2] * s2.z,
    r[0] * r[3] * s2.x + r[1] * r[4] * s2.y + r[2] * r[5] * s2.z,
    r[0] * r[6] * s2.x + r[1] * r[7] * s2.y + r[2] * r[8] * s2.z,
    r[3] * r[3] * s2.x + r[4] * r[4] * s2.y + r[5] * r[5] * s2.z,
    r[3] * r[6] * s2.x + r[4] * r[7] * s2.y + r[5] * r[8] * s2.z,
    r[6] * r[6] * s2.x + r[7] * r[7] * s2.y + r[8] * r[8] * s2.z,
  );
}

fn faceFeature(k: u32) -> f32 {
  return uniforms.features[k / 4u][k % 4u];
}

fn smoothedFaceFeature(k: u32) -> f32 {
  return uniforms.smoothedFeatures[k / 4u][k % 4u];
}

// 面部颜色动态基：有基的高斯按当前特征重算颜色，其余返回静态颜色
fn faceColor(gaussian: u32, staticColor: vec3f) -> vec3f {
  if (uniforms.params.w == 0u) { return staticColor; }
  let row = faceColorIndex[gaussian];
  if (row == 0xFFFFFFFFu) { return staticColor; }
  let components = uniforms.params.z;
  let colorBound = uniforms.bounds.x;
  let dimBound = uniforms.bounds.y;
  var alpha = 0.0;
  if (uniforms.bounds.z > 0.0) { alpha = faceColorLogit[u32(uniforms.bounds.w) + row]; }
  var result: vec3f;
  for (var channel = 0u; channel < 3u; channel += 1u) {
    let base = (row * 3u + channel) * components;
    var delta = 0.0;
    for (var k = 0u; k < components; k += 1u) {
      let feature = faceFeature(k);
      let term = faceColorWeights[base + k] * (feature + alpha * (smoothedFaceFeature(k) - feature));
      delta += select(term, dimBound * tanh(term / dimBound), dimBound > 0.0);
    }
    if (colorBound > 0.0) { delta = colorBound * tanh(delta / colorBound); }
    result[channel] = 1.0 / (1.0 + exp(-(faceColorLogit[row * 3u + channel] + delta)));
  }
  return result;
}

fn meshVertex(vertex: u32) -> vec3f {
  let offset = vertex * 3u;
  return vec3f(meshVertices[offset], meshVertices[offset + 1u], meshVertices[offset + 2u]);
}

// 蒙皮后的顶点 T·[v, 1]
fn posedVertex(vertex: u32) -> vec3f {
  let v = meshVertex(vertex);
  let t = vertex * 12u;
  return vec3f(
    meshTransforms[t] * v.x + meshTransforms[t + 1u] * v.y + meshTransforms[t + 2u] * v.z + meshTransforms[t + 3u],
    meshTransforms[t + 4u] * v.x + meshTransforms[t + 5u] * v.y + meshTransforms[t + 6u] * v.z + meshTransforms[t + 7u],
    meshTransforms[t + 8u] * v.x + meshTransforms[t + 9u] * v.y + meshTransforms[t + 10u] * v.z + meshTransforms[t + 11u],
  );
}

// 三角形正交基 [e1, e2, n]（列向量，row-major 存）；.ok = 0 表示退化。与内核 triangle_frame 一致。
// normal = n′（未归一化）、scale = k 只给 GA 用
struct TriangleFrame {
  matrix: array<f32, 9>,
  ok: bool,
  normal: vec3f,
  scale: f32,
}

fn triangleFrame(a: vec3f, b: vec3f, c: vec3f) -> TriangleFrame {
  let edge = b - a;
  let crossed = cross(edge, c - a);
  let edgeLength = length(edge);
  let normalLength = length(crossed);
  let e1 = edge / max(edgeLength, 1e-12);
  let n = crossed / max(normalLength, 1e-12);
  let e2 = cross(n, e1);
  var frame: TriangleFrame;
  frame.matrix = array<f32, 9>(e1.x, e2.x, n.x, e1.y, e2.y, n.y, e1.z, e2.z, n.z);
  frame.ok = edgeLength > 1e-9 && normalLength > 1e-9;
  frame.normal = crossed;
  frame.scale = 0.5 * (edgeLength + abs(dot(c - a, e2)));
  return frame;
}

fn teethSelected(gaussian: u32) -> bool {
  let word = bindingData[uniforms.teethLayout.y + gaussian / 32u];
  return ((word >> (gaussian % 32u)) & 1u) == 1u;
}

// 胸腔呼吸层位移 Δμ_g（chest_layer3.py:apply，R 为 meshTransforms 3×3 不归一化）
fn chestDelta(vertices: vec3u, barycentric: vec3f, gaussian: u32) -> vec3f {
  if (uniforms.chestLayout.x == 0u || uniforms.teeth.y <= 0.0) { return vec3f(0.0); }
  let fade = bindingValue(uniforms.chestLayout.z + gaussian);
  if (fade <= 0.0) { return vec3f(0.0); }
  var delta = vec3f(0.0);
  for (var corner = 0u; corner < 3u; corner += 1u) {
    let vertex = vertices[corner];
    let dBase = uniforms.chestLayout.y + vertex * 3u;
    let d = vec3f(bindingValue(dBase), bindingValue(dBase + 1u), bindingValue(dBase + 2u));
    let t = vertex * 12u;
    let rotated = vec3f(
      meshTransforms[t] * d.x + meshTransforms[t + 1u] * d.y + meshTransforms[t + 2u] * d.z,
      meshTransforms[t + 4u] * d.x + meshTransforms[t + 5u] * d.y + meshTransforms[t + 6u] * d.z,
      meshTransforms[t + 8u] * d.x + meshTransforms[t + 9u] * d.y + meshTransforms[t + 10u] * d.z,
    );
    delta += barycentric[corner] * rotated;
  }
  return uniforms.teeth.y * fade * delta;
}

fn gaSelected(gaussian: u32) -> bool {
  let word = bindingData[uniforms.gaLayout.z + gaussian / 32u];
  return ((word >> (gaussian % 32u)) & 1u) == 1u;
}

// A·Bᵀ（A、B 都按 TriangleFrame.matrix 的行优先存法）
fn frameProduct(left: array<f32, 9>, right: array<f32, 9>) -> array<f32, 9> {
  var output: array<f32, 9>;
  for (var row = 0u; row < 3u; row += 1u) {
    for (var column = 0u; column < 3u; column += 1u) {
      output[row * 3u + column] = left[row * 3u] * right[column * 3u]
        + left[row * 3u + 1u] * right[column * 3u + 1u] + left[row * 3u + 2u] * right[column * 3u + 2u];
    }
  }
  return output;
}

struct GaResult {
  rotation: array<f32, 9>,
  rho: f32,
}

// GA 绑定【本地临时】：gw = 1 的高斯的旋转与 ρ_eff；w = 0 时原样返回 R_pose
fn gaBinding(triangle: u32, canonical: TriangleFrame, posed: TriangleFrame, poseRotation: array<f32, 9>) -> GaResult {
  let base = uniforms.gaLayout.y + triangle * GA_TRIANGLE_STRIDE;
  let flags = bindingData[base + 13u];
  var reference: array<f32, 9>;
  for (var i = 0u; i < 9u; i += 1u) { reference[i] = bindingValue(base + i); }
  var gaRotation = array<f32, 9>(1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0);
  if ((flags & GA_REFERENCE_FRAME) != 0u && posed.ok) { gaRotation = frameProduct(posed.matrix, reference); }
  // 有向面积比 s = n′(C)·n̂_ref / a_ref；参考面积退化时 s = 1
  var area = 1.0;
  if ((flags & GA_REFERENCE_AREA) != 0u) {
    area = dot(canonical.normal, vec3f(bindingValue(base + 9u), bindingValue(base + 10u), bindingValue(base + 11u)));
  }
  let u = clamp((area - uniforms.ga.x) / (uniforms.ga.y - uniforms.ga.x), 0.0, 1.0);
  let w = u * u * (3.0 - 2.0 * u);
  var rho = 1.0;
  if ((flags & GA_REFERENCE_SCALE) != 0u && posed.ok) { rho = posed.scale / bindingValue(base + 12u); }
  rho = clamp(rho, uniforms.ga.z, uniforms.ga.w);
  var result: GaResult;
  if (w >= 1.0) {
    result.rotation = gaRotation;
  } else if (w <= 0.0) {
    result.rotation = poseRotation;
  } else {
    // 四元数 nlerp；同半球
    let qp = matrixToQuaternion(poseRotation);
    var qg = matrixToQuaternion(gaRotation);
    if (dot(qp, qg) < 0.0) { qg = -qg; }
    result.rotation = quaternionToMatrix(normalize((1.0 - w) * qp + w * qg));
  }
  result.rho = 1.0 + w * (rho - 1.0);
  return result;
}

@compute @workgroup_size(128)
fn packNativeGaussian(@builtin(global_invocation_id) invocation: vec3u) {
  let gaussian = invocation.x;
  if (gaussian >= uniforms.params.x) { return; }
  let bind = FACE_VALUE_COUNT + gaussian * BINDING_STRIDE;
  let triangle = bindingData[bind];
  let barycentric = vec3f(bindingValue(bind + 1u), bindingValue(bind + 2u), bindingValue(bind + 3u));
  let a = gaussian * APPEARANCE_STRIDE;
  let dmu = vec3f(appearance[a], appearance[a + 1u], appearance[a + 2u]);
  let staticRotation = vec4f(appearance[a + 3u], appearance[a + 4u], appearance[a + 5u], appearance[a + 6u]);
  let scale = vec3f(appearance[a + 7u], appearance[a + 8u], appearance[a + 9u]);
  var opacity = appearance[a + 10u];
  if (uniforms.teethLayout.x == 1u && teethSelected(gaussian)) { opacity = opacity * uniforms.teeth.x; }
  let color = faceColor(gaussian, vec3f(appearance[a + 11u], appearance[a + 12u], appearance[a + 13u]));
  let faceOffset = triangle * 3u;
  let vertices = vec3u(bindingData[faceOffset], bindingData[faceOffset + 1u], bindingData[faceOffset + 2u]);

  var surface: vec3f;
  var rotation3: array<f32, 9>;
  // GA 绑定只在 gw = 1 的高斯上改这两项；其余高斯原样用 dmu / scale
  var offset = dmu;
  var gaussianScale = scale;
  if (uniforms.params.y == 1u) {
    // tri_frame：落点 = 蒙皮后三个顶点的重心插值；旋转 = 三角形刚体旋转
    let pa = posedVertex(vertices.x);
    let pb = posedVertex(vertices.y);
    let pc = posedVertex(vertices.z);
    surface = barycentric.x * pa + barycentric.y * pb + barycentric.z * pc;
    let canonicalFrame = triangleFrame(meshVertex(vertices.x), meshVertex(vertices.y), meshVertex(vertices.z));
    let posedFrame = triangleFrame(pa, pb, pc);
    if (canonicalFrame.ok && posedFrame.ok) {
      // R = F_posed · F_canonᵀ
      for (var row = 0u; row < 3u; row += 1u) {
        for (var column = 0u; column < 3u; column += 1u) {
          rotation3[row * 3u + column] =
            posedFrame.matrix[row * 3u] * canonicalFrame.matrix[column * 3u] +
            posedFrame.matrix[row * 3u + 1u] * canonicalFrame.matrix[column * 3u + 1u] +
            posedFrame.matrix[row * 3u + 2u] * canonicalFrame.matrix[column * 3u + 2u];
        }
      }
    } else {
      rotation3 = array<f32, 9>(1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0);
    }
    if (uniforms.gaLayout.x == 1u && gaSelected(gaussian)) {
      let ga = gaBinding(triangle, canonicalFrame, posedFrame, rotation3);
      rotation3 = ga.rotation;
      offset = ga.rho * dmu;
      gaussianScale = ga.rho * scale;
    }
  } else {
    // blend：分别插值 canonical 顶点与完整 3×4 变换（含平移列）
    var canonical = vec3f(0.0);
    var transform: array<f32, 12>;
    for (var component = 0u; component < 12u; component += 1u) { transform[component] = 0.0; }
    for (var selected = 0u; selected < 3u; selected += 1u) {
      let vertex = vertices[selected];
      let weight = barycentric[selected];
      canonical += weight * meshVertex(vertex);
      let transformOffset = vertex * 12u;
      for (var component = 0u; component < 12u; component += 1u) {
        transform[component] += weight * meshTransforms[transformOffset + component];
      }
    }
    rotation3 = array<f32, 9>(
      transform[0], transform[1], transform[2],
      transform[4], transform[5], transform[6],
      transform[8], transform[9], transform[10],
    );
    surface = vec3f(
      dot(vec3f(transform[0], transform[1], transform[2]), canonical) + transform[3],
      dot(vec3f(transform[4], transform[5], transform[6]), canonical) + transform[7],
      dot(vec3f(transform[8], transform[9], transform[10]), canonical) + transform[11],
    );
  }
  let row0 = vec3f(rotation3[0], rotation3[1], rotation3[2]);
  let row1 = vec3f(rotation3[3], rotation3[4], rotation3[5]);
  let row2 = vec3f(rotation3[6], rotation3[7], rotation3[8]);
  let point = surface
    + vec3f(dot(row0, offset), dot(row1, offset), dot(row2, offset))
    + chestDelta(vertices, barycentric, gaussian)
    + uniforms.translation.xyz;
  let rotation = matrixToQuaternion(multiply3(rotation3, quaternionToMatrix(staticRotation)));
  let cov = covariance(gaussianScale, rotation);

  let output = gaussian * PACKED_STRIDE;
  packedGaussians[output] = point.x;
  packedGaussians[output + 1u] = point.y;
  packedGaussians[output + 2u] = point.z;
  packedGaussians[output + 3u] = color.x;
  packedGaussians[output + 4u] = color.y;
  packedGaussians[output + 5u] = color.z;
  packedGaussians[output + 6u] = opacity;
  for (var component = 0u; component < 6u; component += 1u) {
    packedGaussians[output + 7u + component] = cov[component];
  }
}
`,j=128,U=48,L=U+p*4,k=L+p*4,z=k+16,P=z+16,O=P+16,q=O+16,S=q+16;function l(i,e,n,a){const t=i.createBuffer({label:e,size:Math.max(n.byteLength,16),usage:a|GPUBufferUsage.COPY_DST});return i.queue.writeBuffer(t,0,n.buffer,n.byteOffset,n.byteLength),t}function Q(i,e){const n=new Float32Array(i.length+e.length);return n.set(i),n.set(e,i.length),n}function H(...i){const e=new Uint32Array(i.reduce((a,t)=>a+t.length,0));let n=0;for(const a of i)e.set(a,n),n+=a.length;return e}function C(i,e,n){i.writeBuffer(e,0,n.buffer,n.byteOffset,n.byteLength)}async function X(i){const n=(await i.getCompilationInfo()).messages.filter(a=>a.type==="error");if(n.length>0)throw new Error(`Native gaussian pack shader failed: ${n.map(a=>`line ${a.lineNum}: ${a.message}`).join("; ")}`)}class D{constructor(e,n,a,t,r,c,d,h,o,u,m,s,y,g){this.device=e,this.pipeline=n,this.bindGroup=a,this.uniformBuffer=t,this.meshVerticesBuffer=r,this.meshTransformsBuffer=c,this.packedBuffer=d,this.gaussianCount=h,this.bindingMode=o,this.faceColor=u,this.gaParams=m,this.gaLayout=s,this.teethLayout=y,this.chestLayout=g}timing;timingInFlight=!1;gpuMs=0;get lastGpuMs(){return this.gpuMs}timingResources(){return this.timing===void 0&&(this.timing=this.device.features.has("timestamp-query")?{querySet:this.device.createQuerySet({label:"Native pack timing",type:"timestamp",count:2}),resolve:this.device.createBuffer({label:"Native pack timing resolve",size:16,usage:GPUBufferUsage.QUERY_RESOLVE|GPUBufferUsage.COPY_SRC}),readback:this.device.createBuffer({label:"Native pack timing readback",size:16,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST})}:null),this.timing}static async create(e,n,a){const{gaussianCount:t}=n;if(t<=0)throw new Error("No gaussians loaded");const r=n.ga;if(r&&n.bindingMode!==1)throw new Error(`GA binding needs tri_frame binding; got binding_mode ${n.bindingMode}`);const c=e.createShaderModule({label:"Native gaussian pack",code:K});await X(c);const d=await e.createComputePipelineAsync({label:"Native gaussian pipeline",layout:"auto",compute:{module:c,entryPoint:"packNativeGaussian"}}),h=l(e,"Native uniforms",new Float32Array(S/4),GPUBufferUsage.UNIFORM),o=n.faceColor,u=l(e,"Native face color index",o?.index??new Uint32Array(4),GPUBufferUsage.STORAGE),m=l(e,"Native face color weights",o?.weights??new Float32Array(4),GPUBufferUsage.STORAGE),s=o?o.eyeSocketAlpha?Q(o.logit,o.eyeSocketAlpha):o.logit:new Float32Array(4),y=l(e,"Native face color logit",s,GPUBufferUsage.STORAGE),g=n.teethBitmap;if(g&&g.length!==Math.ceil(t/32))throw new Error(`teeth gate bitmap has ${g.length} words; expected ${Math.ceil(t/32)}`);const f=n.chestLayer;if(f){if(f.vertexDisp.length!==a*3)throw new Error(`chest layer vertexDisp has ${f.vertexDisp.length} floats; expected ${a*3}`);if(f.gaussianFade.length!==t)throw new Error(`chest layer gaussianFade has ${f.gaussianFade.length} floats; expected ${t}`)}const w=r?[r.triangles,r.selected]:[],A=g?[g]:[],F=f?[new Uint32Array(f.vertexDisp.buffer,f.vertexDisp.byteOffset,f.vertexDisp.length),new Uint32Array(f.gaussianFade.buffer,f.gaussianFade.byteOffset,f.gaussianFade.length)]:[],N=H(n.binding,...w,...A,...F),M=l(e,"Native binding records",N,GPUBufferUsage.STORAGE),v=n.binding.length,_=v+w.reduce((b,x)=>b+x.length,0),E=_+A.reduce((b,x)=>b+x.length,0),V=r?Uint32Array.of(1,v,v+r.triangles.length,0):new Uint32Array(4),I=g?Uint32Array.of(1,_,0,0):new Uint32Array(4),$=f?Uint32Array.of(1,E,E+F[0].length,0):new Uint32Array(4),W=l(e,"Native appearance records",n.appearance,GPUBufferUsage.STORAGE),T=l(e,"Native canonical vertices",new Float32Array(a*3),GPUBufferUsage.STORAGE),R=l(e,"Native vertex transforms",new Float32Array(a*12),GPUBufferUsage.STORAGE),B=l(e,"Native packed gaussians",new Float32Array(t*G),GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC),Y=e.createBindGroup({label:"Native gaussian bindings",layout:d.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:h}},{binding:1,resource:{buffer:M}},{binding:2,resource:{buffer:T}},{binding:3,resource:{buffer:R}},{binding:4,resource:{buffer:B}},{binding:5,resource:{buffer:W}},{binding:6,resource:{buffer:u}},{binding:7,resource:{buffer:m}},{binding:8,resource:{buffer:y}}]});return new D(e,d,Y,h,T,R,B,t,n.bindingMode,o,r?r.params.slice():new Float32Array(4),V,I,$)}get teethGated(){return this.teethLayout[0]===1}get chestLayered(){return this.chestLayout[0]===1}get eyeSocketSmoothing(){return this.faceColor?.eyeSocketAlpha!==void 0}run(e){const n=performance.now(),a=this.device.queue,t=new ArrayBuffer(S);new Float32Array(t,0,4).set([e.translation[0],e.translation[1],e.translation[2],0]);const r=this.faceColor;if(r&&e.faceColorFeatures?.length!==r.components)throw new Error(`face color features have ${e.faceColorFeatures?.length??0} values; expected ${r.components}`);new Uint32Array(t,16,4).set([this.gaussianCount,this.bindingMode,r?.components??0,r?1:0]);const c=r?.eyeSocketAlpha?e.smoothedFaceColorFeatures:void 0;if(c&&c.length!==r.components)throw new Error(`smoothed face color features have ${c.length} values; expected ${r.components}`);new Float32Array(t,32,4).set([r?.colorBound??0,r?.colorDimBound??0,c?1:0,r?.logit.length??0]),r&&e.faceColorFeatures&&new Float32Array(t,U,p).set(e.faceColorFeatures),c&&new Float32Array(t,L,p).set(c),new Float32Array(t,k,4).set(this.gaParams),new Uint32Array(t,z,4).set(this.gaLayout);let d=0;if(this.teethGated){const s=e.teethGate;if(s===void 0||!(s>=0&&s<=1))throw new Error(`teeth gate value ${s} is not in [0, 1]`);d=s}let h=0;if(this.chestLayered){const s=e.chestBreath??0;if(!Number.isFinite(s)||s<0||s>2.8+1e-6)throw new Error(`chest breath value ${s} is not in [0, 2.8]`);h=s}(this.teethGated||this.chestLayered)&&new Float32Array(t,P,4).set([d,h,0,0]),new Uint32Array(t,O,4).set(this.teethLayout),new Uint32Array(t,q,4).set(this.chestLayout),a.writeBuffer(this.uniformBuffer,0,t),C(a,this.meshVerticesBuffer,e.meshVertices),C(a,this.meshTransformsBuffer,e.meshTransforms);const o=this.device.createCommandEncoder({label:"Native gaussian appearance"}),u=this.timingInFlight?null:this.timingResources(),m=o.beginComputePass(u?{timestampWrites:{querySet:u.querySet,beginningOfPassWriteIndex:0,endOfPassWriteIndex:1}}:void 0);return m.setPipeline(this.pipeline),m.setBindGroup(0,this.bindGroup),m.dispatchWorkgroups(Math.ceil(this.gaussianCount/j)),m.end(),u&&(o.resolveQuerySet(u.querySet,0,2,u.resolve,0),o.copyBufferToBuffer(u.resolve,0,u.readback,0,16)),a.submit([o.finish()]),u&&this.readTiming(u.readback),{packedBuffer:this.packedBuffer,elapsedMs:performance.now()-n}}readTiming(e){this.timingInFlight=!0,e.mapAsync(GPUMapMode.READ).then(()=>{try{const n=new BigUint64Array(e.getMappedRange().slice(0));e.unmap();const a=Number(n[1]-n[0])/1e6;a>=0&&Number.isFinite(a)&&(this.gpuMs=this.gpuMs===0?a:this.gpuMs*.9+a*.1)}catch{}finally{this.timingInFlight=!1}},()=>{this.timingInFlight=!1})}async readPacked(){const e=this.gaussianCount*G*4,n=this.device.createBuffer({label:"Native packed readback",size:e,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ}),a=this.device.createCommandEncoder();a.copyBufferToBuffer(this.packedBuffer,0,n,0,e),this.device.queue.submit([a.finish()]),await n.mapAsync(GPUMapMode.READ);const t=new Float32Array(n.getMappedRange().slice(0));return n.unmap(),n.destroy(),t}}export{D as NativeGaussianGpuRuntime};
