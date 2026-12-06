//! 型付きMotion Projectを整数Frameごとの描画Packetへ評価する。

use std::collections::HashSet;
use std::f64::consts::PI;

use super::MotionError;
use super::project::{Animation, KeyFrame, Model, ModelPart, MotionProject, Track};
use super::request::MotionKind;

#[derive(Clone, Debug, PartialEq)]
pub(super) struct DrawPacket {
    pub(super) cut_index: usize,
    pub(super) part_index: usize,
    pub(super) blend_mode: i64,
    pub(super) opacity: f32,
    pub(super) vertices: [[f32; 2]; 4],
}

#[derive(Clone)]
struct PartState {
    base_index: usize,
    parent: i64,
    id: i64,
    image_index: i64,
    z_index: i64,
    z_order: i64,
    x: f64,
    y: f64,
    pivot_x: f64,
    pivot_y: f64,
    scale_factor_x: f64,
    scale_factor_y: f64,
    opacity_factor: f64,
    angle: f64,
    glow: i64,
    flip_x: i64,
    flip_y: i64,
    native_scale_x: f64,
    native_scale_y: f64,
    native_opacity: f64,
    native_flip_x: bool,
    native_flip_y: bool,
    matrix: Option<[f64; 6]>,
    vertices: Option<[[f64; 2]; 4]>,
}

pub(super) fn evaluate(
    project: &MotionProject,
    motion: MotionKind,
    frame: u32,
) -> Result<Vec<DrawPacket>, MotionError> {
    let animation = project
        .animations
        .get(&motion)
        .ok_or_else(|| MotionError::invalid("requested animation is missing"))?;
    if i64::from(frame) > animation.viewer_last_frame() {
        return Err(MotionError::invalid(format!(
            "frame {frame} exceeds animation maximum {}",
            animation.viewer_last_frame()
        )));
    }
    let cut_count = project.cuts.len() as i32;
    let invalid = |cut: i32| cut < 0 || cut >= cut_count;
    let retains_geometry = project.model.parts.iter().any(|p| p.id >= 0 && invalid(p.image_index as i32))
        || animation.tracks.iter().filter(|track| track.property == 2)
            .any(|track| track.keys.iter().any(|key| invalid(key.value as i32)));
    let first = if retains_geometry { 0 } else { frame };
    let mut parts: Vec<PartState> = Vec::new();
    for at in first..=frame {
        let mut next = integer_pose(&project.model, animation, i64::from(at))?;
        for (part, previous) in next.iter_mut().zip(&parts) {
            part.matrix = previous.matrix;
            part.vertices = previous.vertices;
        }
        calculate_transforms(&mut next, project)?;
        parts = next;
    }
    parts.sort_by_key(|part| part.z_order);
    packets(project, &parts)
}

fn reset_part(base: &ModelPart, model: &Model) -> PartState {
    PartState {
        base_index: base.index,
        parent: base.parent,
        id: base.id,
        image_index: base.image_index,
        z_index: base.z_index,
        z_order: base.z_index * model.parts.len() as i64 + base.index as i64,
        x: base.x as f64,
        y: base.y as f64,
        pivot_x: base.pivot_x as f64,
        pivot_y: base.pivot_y as f64,
        scale_factor_x: model.scale_unit as f64,
        scale_factor_y: model.scale_unit as f64,
        opacity_factor: model.opacity_unit as f64,
        angle: base.angle as f64,
        glow: base.glow,
        flip_x: 1,
        flip_y: 1,
        native_scale_x: 0.0,
        native_scale_y: 0.0,
        native_opacity: 0.0,
        native_flip_x: false,
        native_flip_y: false,
        matrix: None,
        vertices: None,
    }
}

fn integer_pose(
    model: &Model,
    animation: &Animation,
    frame: i64,
) -> Result<Vec<PartState>, MotionError> {
    let mut parts = model
        .parts
        .iter()
        .map(|part| reset_part(part, model))
        .collect::<Vec<_>>();
    for track in &animation.tracks {
        if let Some(value) = evaluate_track(track, frame)? {
            apply_property(&mut parts, track.part_index, track.property, value, model)?;
        }
    }
    validate_animated_parents(&mut parts);
    Ok(parts)
}

fn resolve_track_frame(track: &Track, frame: i64) -> i64 {
    let first = track.first_frame as i32;
    let last = track.last_frame as i32;
    let frame = frame as i32;
    if frame < first || frame < last || last == first {
        return i64::from(frame);
    }
    let period = last.wrapping_sub(first);
    let elapsed = frame.wrapping_sub(first);
    let iteration = signed_word_div(elapsed, period);
    if track.loop_value == -1 || (track.loop_value > 0 && i64::from(iteration) < track.loop_value) {
        i64::from(first.wrapping_add(elapsed.wrapping_sub(iteration.wrapping_mul(period))))
    } else {
        i64::from(last)
    }
}

fn evaluate_track(track: &Track, frame: i64) -> Result<Option<f64>, MotionError> {
    let keys = &track.keys;
    let Some((first, last)) = keys.first().zip(keys.last()) else {
        return Ok(None);
    };
    if frame < first.frame {
        return Ok(None);
    }
    let frame = resolve_track_frame(track, frame);
    if first.frame == last.frame {
        return Ok(Some(first.value as f64));
    }
    if frame == last.frame {
        return Ok(Some(last.value as f64));
    }
    for (index, pair) in keys.windows(2).enumerate() {
        let [current, next] = [&pair[0], &pair[1]];
        if frame < current.frame || frame >= next.frame {
            continue;
        }
        if current.easing == 1 {
            return Ok(Some(current.value as f64));
        }
        if current.easing == 3 {
            return lagrange(keys, index, frame).map(Some);
        }
        let numerator = (frame as i32).wrapping_sub(current.frame as i32);
        let denominator = (next.frame as i32).wrapping_sub(current.frame as i32);
        let start = current.value as i32;
        let delta = (next.value as i32).wrapping_sub(start);
        if current.easing == 0 {
            let variation = signed_word_div(delta.wrapping_mul(numerator), denominator);
            return Ok(Some(f64::from(start.wrapping_add(variation))));
        }
        if current.easing != 2 {
            return Ok(Some(0.0));
        }
        let progress = f64::from(numerator) / f64::from(denominator);
        let power = current.easing_power as i32;
        let eased = if power < 0 {
            (1.0 - (1.0 - progress).powf(f64::from(power.wrapping_neg()))).sqrt()
        } else {
            1.0 - (1.0 - progress.powf(f64::from(power))).sqrt()
        };
        return Ok(Some(f64::from(f64::from(delta).mul_add(eased, f64::from(start)) as i32)));
    }
    Ok(Some(0.0))
}

fn lagrange(keys: &[KeyFrame], index: usize, frame: i64) -> Result<f64, MotionError> {
    let mut low = index;
    let mut high = index;
    while low > 0 && keys[low - 1].easing == 3 {
        low -= 1;
    }
    while high < keys.len() - 1 {
        high += 1;
        if keys[high].easing != 3 {
            break;
        }
    }
    let mut sum = 0_i64;
    for current in low..=high {
        let mut value = keys[current].value.wrapping_mul(4096);
        for other in low..=high {
            if other == current {
                continue;
            }
            let denominator = keys[current].frame - keys[other].frame;
            value = if denominator == 0 { 0 } else {
                value.wrapping_mul(frame - keys[other].frame).wrapping_div(denominator)
            };
        }
        sum = sum.wrapping_add(value);
    }
    Ok(f64::from((sum / 4096) as i32))
}


fn apply_property(
    parts: &mut [PartState],
    part_index: usize,
    property: i64,
    value: f64,
    model: &Model,
) -> Result<(), MotionError> {
    let base = &model.parts[part_index];
    let part_count = parts.len() as i64;
    let part = &mut parts[part_index];
    let add_delta = |base: i64| f64::from((base as i32).wrapping_add(value as i32));
    match property {
        0 => part.parent = value.trunc() as i64,
        1 => part.id = value.trunc() as i64,
        2 => part.image_index = value.trunc() as i64,
        3 => {
            part.z_index = value.trunc() as i64;
            part.z_order = part.z_index * part_count + part_index as i64;
        }
        4 => part.x = add_delta(base.x),
        5 => part.y = add_delta(base.y),
        6 => part.pivot_x = add_delta(base.pivot_x),
        7 => part.pivot_y = add_delta(base.pivot_y),
        8 => {
            part.scale_factor_x = value;
            part.scale_factor_y = value;
        }
        9 => part.scale_factor_x = value,
        10 => part.scale_factor_y = value,
        11 => part.angle = add_delta(base.angle),
        12 => part.opacity_factor = value,
        13 => part.flip_x = if value == 0.0 { 1 } else { -1 },
        14 => part.flip_y = if value == 0.0 { 1 } else { -1 },
        _ => {}
    }
    Ok(())
}

fn valid_parent(part_index: usize, parent: i64, parts: &[PartState]) -> bool {
    let mut visited = HashSet::from([part_index as i64]);
    let mut current = parent;
    while current >= 0 && current < parts.len() as i64 && visited.insert(current) {
        current = parts[current as usize].parent;
    }
    current == -1
}

fn validate_animated_parents(parts: &mut [PartState]) {
    for index in 0..parts.len() {
        if !valid_parent(index, parts[index].parent, parts) {
            parts[index].parent = if index == 0 { -1 } else { 0 };
        }
    }
}

fn calculate_transforms(
    parts: &mut [PartState],
    project: &MotionProject,
) -> Result<(), MotionError> {
    let mut pending = (0..parts.len()).collect::<Vec<_>>();
    let mut completed = HashSet::from([-1_i64]);
    while !pending.is_empty() {
        let mut progressed = false;
        let mut cursor = 0;
        while cursor < pending.len() {
            let index = pending[cursor];
            if !completed.contains(&parts[index].parent) {
                cursor += 1;
                continue;
            }
            calculate_part_transform(index, parts, project)?;
            pending.remove(cursor);
            completed.insert(index as i64);
            progressed = true;
        }
        if !progressed {
            return Err(MotionError::invalid(
                "animated parent graph cannot be resolved",
            ));
        }
    }
    Ok(())
}

fn calculate_part_transform(
    index: usize,
    parts: &mut [PartState],
    project: &MotionProject,
) -> Result<(), MotionError> {
    let parent = (parts[index].parent >= 0).then(|| parts[parts[index].parent as usize].clone());
    let base = &project.model.parts[index];
    let scale_unit = project.model.scale_unit as f64;
    let opacity_unit = project.model.opacity_unit as f64;
    let part = &mut parts[index];
    if let Some(parent) = &parent {
        part.native_scale_x = inherit(base.scale_x, part.scale_factor_x, parent.native_scale_x, scale_unit);
        part.native_scale_y = inherit(base.scale_y, part.scale_factor_y, parent.native_scale_y, scale_unit);
        part.native_opacity = inherit(base.opacity, part.opacity_factor, parent.native_opacity, opacity_unit);
        part.native_flip_x = (part.flip_x < 0) != parent.native_flip_x;
        part.native_flip_y = (part.flip_y < 0) != parent.native_flip_y;
    } else {
        part.native_scale_x = scale(base.scale_x as f64, part.scale_factor_x, scale_unit);
        part.native_scale_y = scale(base.scale_y as f64, part.scale_factor_y, scale_unit);
        part.native_opacity = scale(base.opacity as f64, part.opacity_factor, opacity_unit);
        part.native_flip_x = part.flip_x < 0;
        part.native_flip_y = part.flip_y < 0;
    }
    if part.flip_x < 0 {
        part.native_scale_x = f64::from((part.native_scale_x as i32).wrapping_neg());
    }
    if part.flip_y < 0 {
        part.native_scale_y = f64::from((part.native_scale_y as i32).wrapping_neg());
    }
    let cut = project.cuts.get(part.image_index as usize);
    // 0046e194は無効cutで行列を保持し、非描画グループは子に渡す行列を更新する。
    if part.id != -1 && cut.is_none() {
        part.matrix.get_or_insert([0.0; 6]);
        return Ok(());
    }
    let matrix = if let Some(parent) = &parent {
        translate(
            parent.matrix.unwrap_or([0.0; 6]),
            scale(parent.native_scale_x, part.x, scale_unit),
            scale(parent.native_scale_y, part.y, scale_unit),
        )
    } else {
        translation(
            f64::from((part.x as i32).wrapping_sub(base.x as i32)),
            f64::from((part.y as i32).wrapping_sub(base.y as i32)),
        )
    };
    let mut angle = f64::from((part.angle as f32 * 360.0) / project.model.angle_unit as f32) * PI / 180.0;
    if part.native_flip_x != part.native_flip_y {
        angle = -angle;
    }
    part.matrix = Some(rotate(matrix, angle));
    let matrix = part.matrix.unwrap();
    if part.id == -1 {
        part.vertices = Some(part.vertices.unwrap_or([[0.0; 2]; 4]).map(|[x, y]| point(matrix, x, y)));
        return Ok(());
    }
    let Some(cut) = cut else {
        return Ok(());
    };
    let left = scale(f64::from((part.native_scale_x as i32).wrapping_neg()), part.pivot_x, scale_unit);
    let top = scale(f64::from((part.native_scale_y as i32).wrapping_neg()), part.pivot_y, scale_unit);
    let right = f64::from((left as i32).wrapping_add(scale(part.native_scale_x, cut.width as f64, scale_unit) as i32));
    let bottom = f64::from((top as i32).wrapping_add(scale(part.native_scale_y, cut.height as f64, scale_unit) as i32));
    part.vertices = Some([
        point(matrix, left, top),
        point(matrix, left, bottom),
        point(matrix, right, bottom),
        point(matrix, right, top),
    ]);
    Ok(())
}

fn fround(value: f64) -> f64 {
    value as f32 as f64
}

fn translation(x: f64, y: f64) -> [f64; 6] {
    [1.0, 0.0, fround(x), 0.0, 1.0, fround(y)]
}

fn signed_word_div(numerator: i32, denominator: i32) -> i32 {
    if denominator == 0 { 0 } else { numerator.wrapping_div(denominator) }
}

fn scale(a: f64, b: f64, unit: f64) -> f64 {
    f64::from(signed_word_div((a as i32).wrapping_mul(b as i32), unit as i32))
}

fn inherit(base: i64, factor: f64, parent: f64, unit: f64) -> f64 {
    let product = base.wrapping_mul(factor as i64).wrapping_mul(parent as i64);
    f64::from(product.wrapping_div(unit as i64).wrapping_div(unit as i64) as i32)
}

fn translate_row(row: &[f64], x: f64, y: f64) -> f32 {
    row[2] as f32 + (row[0] as f32).mul_add(x as f32, row[1] as f32 * y as f32)
}

fn translate(mut matrix: [f64; 6], x: f64, y: f64) -> [f64; 6] {
    matrix[2] = f64::from(translate_row(&matrix, x, y));
    matrix[5] = f64::from(translate_row(&matrix[3..], x, y));
    matrix
}

fn rotate(mut matrix: [f64; 6], angle: f64) -> [f64; 6] {
    let (sine, cosine) = (angle.sin() as f32, angle.cos() as f32);
    for row in matrix.chunks_exact_mut(3) {
        let (a, b) = (row[0] as f32, row[1] as f32);
        row[0] = f64::from(a.mul_add(cosine, sine * b));
        row[1] = f64::from((-a).mul_add(sine, cosine * b));
    }
    matrix
}

fn point(matrix: [f64; 6], x: f64, y: f64) -> [f64; 2] {
    [f64::from(translate_row(&matrix, x, y) as i32), f64::from(translate_row(&matrix[3..], x, y) as i32)]
}

fn model_anchor(parts: &[PartState], model: &Model) -> Result<[f64; 2], MotionError> {
    let Some(anchor) = model.anchor else {
        return Ok([0.0, 0.0]);
    };
    let target_index = usize::try_from(anchor[0]).unwrap_or(0);
    let Some(target) = parts.iter().find(|part| part.base_index == target_index) else {
        return Ok([0.0, 0.0]);
    };
    let Some(matrix) = target.matrix else {
        return Ok([0.0, 0.0]);
    };
    let local_x = scale(f64::from((anchor[2] as i32).wrapping_sub(target.pivot_x as i32)),
        target.native_scale_x, model.scale_unit as f64);
    let local_y = scale(f64::from((anchor[3] as i32).wrapping_sub(target.pivot_y as i32)),
        target.native_scale_y, model.scale_unit as f64);
    Ok(point(matrix, local_x, local_y))
}

fn packets(project: &MotionProject, parts: &[PartState]) -> Result<Vec<DrawPacket>, MotionError> {
    let anchor = model_anchor(parts, &project.model)?;
    let mut blend_mode = 0;
    let mut packets = Vec::new();
    for part in parts {
        if part.id >= 0 && (0..4).contains(&part.glow) {
            blend_mode = part.glow;
        }
        if part.id < 0 || project.cuts.get(part.image_index as usize).is_none() {
            continue;
        }
        let Some(vertices) = part.vertices else {
            continue;
        };
        let opacity = scale(part.native_opacity, 255.0, project.model.opacity_unit as f64);
        if opacity == 0.0 {
            continue;
        }
        packets.push(DrawPacket {
            cut_index: part.image_index as usize,
            part_index: part.base_index,
            blend_mode,
            opacity: opacity as f32 / 255.0,
            vertices: vertices.map(|vertex| {
                [
                    (vertex[0] as i32).wrapping_sub(anchor[0] as i32) as f32,
                    (vertex[1] as i32).wrapping_sub(anchor[1] as i32) as f32,
                ]
            }),
        });
    }
    Ok(packets)
}

#[test]
#[ignore = "KBC_MOTION_TEST_ASSETS must point to the original ImageData directory"]
fn original_attack_key_boundaries() {
    use super::assets::MotionAssets;
    use std::{collections::HashMap, fs, path::PathBuf};

    let root = PathBuf::from(std::env::var_os("KBC_MOTION_TEST_ASSETS").unwrap());
    let read = |name| fs::read(root.join(name)).unwrap();
    let assets = MotionAssets {
        sprite: Vec::new(),
        imgcut: read("837_c.imgcut"),
        model: read("837_c.mamodel"),
        animations: HashMap::from([(MotionKind::Attack, read("837_c02.maanim"))]),
    };
    let project = MotionProject::parse(&assets).unwrap();
    let animation = &project.animations[&MotionKind::Attack];
    for frame in 81..=106 {
        assert_eq!(integer_pose(&project.model, animation, frame).unwrap()[66].parent, 76);
    }
    // JP 16.0.4のARM64実命令で得たキーフレーム境界と積和の値。
    for (frame, index, expected) in [
        (13, 83, -30.0), (16, 112, 3.0),
        (67, 5, 2.0), (67, 39, 0.0), (67, 68, -34.0), (67, 71, 0.0), (97, 81, -3.0),
    ] {
        let track = &animation.tracks[index];
        assert_eq!(evaluate_track(track, frame).unwrap(), Some(expected));
    }
    let mut count = 0;
    let mut hash = 0xcbf2_9ce4_8422_2325_u64;
    for frame in 0..=120 {
        let mut packets = evaluate(&project, MotionKind::Attack, frame).unwrap();
        packets.sort_by_key(|packet| packet.part_index);
        count += packets.len();
        for packet in packets {
            let values = [packet.part_index as i32]
                .into_iter()
                .chain(packet.vertices.into_iter().flatten().map(|value| value as i32))
                .chain([(packet.opacity * 255.0).round() as i32]);
            for value in values {
                hash = (hash ^ u64::from(value as u32)).wrapping_mul(0x0100_0000_01b3);
            }
        }
    }
    // 全121姿勢の部品番号・4頂点・αバイトを原本の実命令結果と照合する。
    assert_eq!((count, hash), (13_079, 0xd49a_5d6a_979d_a030));
}
