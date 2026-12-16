use rune::Pixels;
use std::{collections::HashMap, sync::LazyLock};

const PROJECT_ICONS: [(&str, &[u8]); 4] = [
    (
        "/home/donnes/Work/donnes/unblock/public/favicon.png",
        include_bytes!("../fixtures/project-icons/unblock.png"),
    ),
    (
        "/home/donnes/Work/donnes/vorea/public/favicon.png",
        include_bytes!("../fixtures/project-icons/vorea.png"),
    ),
    (
        "/home/donnes/Work/donnes/monodrive/public/favicon.png",
        include_bytes!("../fixtures/project-icons/monodrive.png"),
    ),
    (
        "provider-icon://antigravity",
        include_bytes!("../../../assets/providers/antigravity.png"),
    ),
];

pub fn get(src: &str) -> Option<&'static Pixels> {
    static IMAGES: LazyLock<HashMap<&str, Pixels>> = LazyLock::new(|| {
        PROJECT_ICONS
            .iter()
            .map(|(src, bytes)| (*src, decode(bytes)))
            .collect()
    });
    IMAGES.get(src)
}

fn decode(png: &[u8]) -> Pixels {
    let mut reader = png::Decoder::new(std::io::Cursor::new(png))
        .read_info()
        .expect("fixture image");
    let mut rgba = vec![0; reader.output_buffer_size().expect("fixture image size")];
    let info = reader.next_frame(&mut rgba).expect("fixture image frame");
    assert_eq!(
        (info.color_type, info.bit_depth),
        (png::ColorType::Rgba, png::BitDepth::Eight),
        "fixture images are 8-bit RGBA"
    );
    rgba.truncate(info.buffer_size());
    Pixels::from_rgba(info.width, info.height, rgba)
}
