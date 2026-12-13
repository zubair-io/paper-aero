use std::{
    env,
    io::{Read, Write},
    os::unix::net::UnixStream,
    path::Path,
};
fn main() -> std::io::Result<()> {
    let mut socket = UnixStream::connect("/run/host-bridge.sock")?;
    let mut args = env::args();
    let exe = args.next().unwrap();
    let name = Path::new(&exe).file_name().unwrap().to_str().unwrap();
    let path = env::current_dir()?;
    let cwd = path
        .strip_prefix("/workspace")
        .expect("outside workspace")
        .to_str()
        .unwrap();
    for field in [name, cwd]
        .into_iter()
        .chain(args.collect::<Vec<_>>().iter().map(String::as_str))
    {
        socket.write_all(field.as_bytes())?;
        socket.write_all(&[0])?;
    }
    socket.shutdown(std::net::Shutdown::Write)?;
    let mut bytes = Vec::new();
    socket.read_to_end(&mut bytes)?;
    let code = bytes.pop().unwrap_or(126);
    if code == 0 {
        std::io::stdout().write_all(&bytes)?;
    } else {
        std::io::stderr().write_all(&bytes)?;
    }
    std::process::exit(code as i32)
}
