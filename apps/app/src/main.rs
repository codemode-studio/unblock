fn main() {
    rune::App::new(unblock_app::window::spec())
        .chrome(unblock_app::window::CHROME)
        .run();
}
