//! Spriteを一度decodeし、再利用PixmapへFrameを直接合成する。

use tiny_skia::{
    BlendMode, Color, FillRule, FilterQuality, IntRect, Paint, PathBuilder, Pattern, Pixmap,
    PixmapPaint, PixmapRef, SpreadMode, Transform,
};

use super::MotionError;
use super::evaluate::DrawPacket;
use super::layout::Layout;
use super::project::Cut;

struct SpriteCut {
    pixmap: Pixmap,
    normal_bounds: Option<[f32; 4]>,
    light_bounds: Option<[f32; 4]>,
}

pub(super) struct SpriteSheet {
    cuts: Vec<SpriteCut>,
}

impl SpriteSheet {
    pub(super) fn decode(
        data: &[u8],
        cuts: &[Cut],
        context: &crate::media::RenderContext,
    ) -> Result<Self, MotionError> {
        // 圧縮byte数とは別に、展開と切り抜きの合計を512MiB環境向けに制限する。
        let dimensions = data
            .get(16..24)
            .ok_or_else(|| MotionError::invalid("sprite PNG header is missing"))?;
        let width = u32::from_be_bytes(dimensions[..4].try_into().unwrap());
        let height = u32::from_be_bytes(dimensions[4..].try_into().unwrap());
        let cut_pixels = cuts.iter().try_fold(0u64, |sum, cut| {
            let pixels = u64::try_from(cut.width)
                .ok()?
                .checked_mul(u64::try_from(cut.height).ok()?)?;
            sum.checked_add(pixels)
        });
        if u64::from(width) * u64::from(height) > 8 * 1024 * 1024
            || cut_pixels.is_none_or(|pixels| pixels > 16 * 1024 * 1024)
        {
            return Err(MotionError::invalid("sprite memory limit exceeded"));
        }
        context
            .check_memory(
                (u64::from(width) * u64::from(height) + cut_pixels.unwrap_or_default()) * 4,
            )
            .map_err(|error| MotionError::render(error.to_string()))?;
        let sprite = Pixmap::decode_png(data)
            .map_err(|error| MotionError::invalid(format!("sprite PNG decode failed: {error}")))?;
        let mut decoded_cuts = Vec::with_capacity(cuts.len());
        for cut in cuts {
            let x = i32::try_from(cut.x)
                .map_err(|_| MotionError::invalid("sprite cut x is outside the supported range"))?;
            let y = i32::try_from(cut.y)
                .map_err(|_| MotionError::invalid("sprite cut y is outside the supported range"))?;
            let width = u32::try_from(cut.width)
                .map_err(|_| MotionError::invalid("sprite cut width is invalid"))?;
            let height = u32::try_from(cut.height)
                .map_err(|_| MotionError::invalid("sprite cut height is invalid"))?;
            let rect = IntRect::from_xywh(x, y, width, height)
                .ok_or_else(|| MotionError::invalid("sprite cut rectangle is invalid"))?;
            let pixmap = sprite
                .clone_rect(rect)
                .ok_or_else(|| MotionError::invalid("sprite cut is outside the PNG"))?;
            let (normal_bounds, light_bounds) = visible_bounds(&pixmap);
            decoded_cuts.push(SpriteCut {
                pixmap,
                normal_bounds,
                light_bounds,
            });
        }
        Ok(Self { cuts: decoded_cuts })
    }

    pub(super) fn visible_bounds(
        &self,
        cut_index: usize,
        blend_mode: i64,
    ) -> Result<Option<[f32; 4]>, MotionError> {
        let cut = self
            .cuts
            .get(cut_index)
            .ok_or_else(|| MotionError::invalid("draw packet references a missing sprite cut"))?;
        Ok(match blend_mode {
            1 | 3 => cut.light_bounds,
            2 => Some([0.0, 0.0, 1.0, 1.0]),
            _ => cut.normal_bounds,
        })
    }
}

pub(super) struct Rasterizer {
    sprite: SpriteSheet,
    frame: Pixmap,
    layout: Layout,
    multiply_layer: Option<Pixmap>,
}

impl Rasterizer {
    pub(super) fn new(sprite: SpriteSheet, layout: Layout) -> Result<Self, MotionError> {
        let frame = Pixmap::new(layout.width, layout.height)
            .ok_or_else(|| MotionError::render("frame buffer allocation failed"))?;
        Ok(Self {
            sprite,
            frame,
            layout,
            multiply_layer: None,
        })
    }

    pub(super) fn render(&mut self, packets: &[DrawPacket]) -> Result<&[u8], MotionError> {
        self.frame.fill(Color::from_rgba8(0x25, 0x2a, 0x32, 0xff));
        for packet in packets {
            if packet.opacity == 0.0 {
                continue;
            }
            // tiny-skiaには正規化した値を渡し、評価器には符号と範囲を残す。
            let opacity = packet.opacity.clamp(0.0, 1.0);
            let cut = self.sprite.cuts.get(packet.cut_index).ok_or_else(|| {
                MotionError::invalid("draw packet references a missing sprite cut")
            })?;
            if packet.blend_mode == 2 {
                let layer = self.multiply_layer.get_or_insert_with(|| {
                    Pixmap::new(cut.pixmap.width(), cut.pixmap.height())
                        .expect("validated sprite cut dimensions")
                });
                if layer.width() != cut.pixmap.width() || layer.height() != cut.pixmap.height() {
                    *layer = Pixmap::new(cut.pixmap.width(), cut.pixmap.height())
                        .ok_or_else(|| MotionError::render("multiply layer allocation failed"))?;
                }
                layer.fill(Color::BLACK);
                layer.draw_pixmap(
                    0,
                    0,
                    cut.pixmap.as_ref(),
                    &PixmapPaint {
                        opacity,
                        blend_mode: BlendMode::SourceOver,
                        quality: FilterQuality::Bilinear,
                    },
                    Transform::identity(),
                    None,
                );
                draw_quad(&mut self.frame, layer.as_ref(), &self.layout, packet, 1.0, BlendMode::Multiply)?;
            } else {
                draw_quad(
                    &mut self.frame, cut.pixmap.as_ref(), &self.layout,
                    packet, opacity, blend_mode(packet.blend_mode),
                )?;
            }
        }
        Ok(self.frame.data())
    }

    pub(super) fn dimensions(&self) -> (u32, u32) {
        (self.layout.width, self.layout.height)
    }

    pub(super) fn rgba(&self) -> &[u8] {
        self.frame.data()
    }
}

// UV空間の対角線 u+v=1 を共有する2三角形。
const QUAD_TRIANGLES: [[usize; 3]; 2] = [[0, 1, 3], [2, 3, 1]];

pub(super) fn quad_point(vertices: &[[f32; 2]; 4], u: f32, v: f32) -> [f32; 2] {
    let (triangle, u, v) = if u + v <= 1.0 {
        (QUAD_TRIANGLES[0], u, v)
    } else {
        (QUAD_TRIANGLES[1], 1.0 - u, 1.0 - v)
    };
    let [base, vertical, horizontal] = triangle.map(|index| vertices[index]);
    std::array::from_fn(|axis| {
        base[axis] + u * (horizontal[axis] - base[axis]) + v * (vertical[axis] - base[axis])
    })
}

fn draw_quad(
    frame: &mut Pixmap,
    pixmap: PixmapRef<'_>,
    layout: &Layout,
    packet: &DrawPacket,
    opacity: f32,
    blend: BlendMode,
) -> Result<(), MotionError> {
    let width = pixmap.width() as f32;
    let height = pixmap.height() as f32;
    let [top_left, bottom_left, bottom_right, top_right] = packet.vertices;
    let parallelogram = (0..2).all(|axis| {
        f64::from(top_left[axis]) + f64::from(bottom_right[axis])
            == f64::from(bottom_left[axis]) + f64::from(top_right[axis])
    });
    let screen = |[x, y]: [f32; 2]| {
        [layout.origin_x + x * layout.scale, layout.origin_y + y * layout.scale]
    };
    for (index, triangle) in QUAD_TRIANGLES.into_iter().enumerate() {
        let [base, vertical, horizontal] = triangle.map(|i| packet.vertices[i]);
        let direction = if index == 0 { 1.0 } else { -1.0 };
        let dx = |axis: usize| direction * (horizontal[axis] - base[axis]) * layout.scale / width;
        let dy = |axis: usize| direction * (vertical[axis] - base[axis]) * layout.scale / height;
        let mut origin = screen(base);
        if index == 1 {
            origin[0] -= dx(0) * width + dy(0) * height;
            origin[1] -= dx(1) * width + dy(1) * height;
        }
        let transform = Transform::from_row(dx(0), dx(1), dy(0), dy(1), origin[0], origin[1]);
        if !transform.is_finite() {
            return Err(MotionError::invalid("raster transform is not finite"));
        }
        if parallelogram {
            frame.draw_pixmap(
                0, 0, pixmap,
                &PixmapPaint { opacity, blend_mode: blend, quality: FilterQuality::Bilinear },
                transform, None,
            );
            break;
        }

        let [a, b, c] = [base, vertical, horizontal].map(screen);
        let mut path = PathBuilder::new();
        path.move_to(a[0], a[1]);
        path.line_to(b[0], b[1]);
        path.line_to(c[0], c[1]);
        path.close();
        if let Some(path) = path.finish() {
            // 共通辺の両側を別々に合成するため、被覆率で二重にブレンドしない。
            let paint = Paint {
                shader: Pattern::new(pixmap, SpreadMode::Pad, FilterQuality::Bilinear, opacity, transform),
                blend_mode: blend,
                anti_alias: false,
                ..Paint::default()
            };
            frame.fill_path(&path, &paint, FillRule::Winding, Transform::identity(), None);
        }
    }
    Ok(())
}

fn visible_bounds(pixmap: &Pixmap) -> (Option<[f32; 4]>, Option<[f32; 4]>) {
    let width = pixmap.width() as usize;
    let height = pixmap.height() as usize;
    let mut normal = PixelBounds::new(width, height);
    let mut light = PixelBounds::new(width, height);
    for y in 0..height {
        for x in 0..width {
            let pixel = &pixmap.data()[(y * width + x) * 4..][..4];
            if pixel[3] == 0 {
                continue;
            }
            normal.include(x, y);
            if pixel[..3].iter().any(|value| *value != 0) {
                light.include(x, y);
            }
        }
    }
    (
        normal.normalized(width, height),
        light.normalized(width, height),
    )
}

struct PixelBounds {
    left: usize,
    top: usize,
    right: usize,
    bottom: usize,
}

impl PixelBounds {
    fn new(width: usize, height: usize) -> Self {
        Self {
            left: width,
            top: height,
            right: 0,
            bottom: 0,
        }
    }

    fn include(&mut self, x: usize, y: usize) {
        self.left = self.left.min(x);
        self.top = self.top.min(y);
        self.right = self.right.max(x + 1);
        self.bottom = self.bottom.max(y + 1);
    }

    fn normalized(&self, width: usize, height: usize) -> Option<[f32; 4]> {
        (self.right > self.left && self.bottom > self.top).then_some([
            self.left as f32 / width as f32,
            self.top as f32 / height as f32,
            self.right as f32 / width as f32,
            self.bottom as f32 / height as f32,
        ])
    }
}

fn blend_mode(value: i64) -> BlendMode {
    match value {
        1 => BlendMode::Plus,
        2 => BlendMode::Multiply,
        3 => BlendMode::Screen,
        _ => BlendMode::SourceOver,
    }
}
