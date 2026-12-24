use std::{env, path::PathBuf, process::Command};

fn main() {
    napi_build::setup();
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") { return; }
    let output = PathBuf::from(env::var_os("OUT_DIR").expect("OUT_DIR"));
    let mac = env::var("CARGO_CFG_TARGET_OS").unwrap() == "macos";
    let cc = if mac { "/usr/bin/cc".into() } else { env::var_os("CC").unwrap_or_else(|| "cc".into()) };
    let ar = if mac { "/usr/bin/ar".into() } else { env::var_os("AR").unwrap_or_else(|| "ar".into()) };
    let library = output.join("libcorptie_safe_fs.a");
    let mut archive = Command::new(ar);
    archive.arg("crs").arg(&library);
    let mut sources = vec!["safe_fs", "source_journal"];
    if mac {
        sources.push("mcp_keychain");
        println!("cargo:rustc-link-lib=framework=Security");
        println!("cargo:rustc-link-lib=framework=CoreFoundation");
    }
    for name in sources {
        let source = format!("src/{name}.c");
        let object = output.join(format!("{name}.o"));
        let status = Command::new(&cc)
            .args(["-std=c11", "-Wall", "-Wextra", "-Werror", "-fPIC", "-c", &source, "-o"])
            .arg(&object).status().expect("compile native source");
        assert!(status.success(), "failed to compile {source}");
        archive.arg(object);
        println!("cargo:rerun-if-changed={source}");
    }
    assert!(archive.status().expect("archive native objects").success());
    println!("cargo:rustc-link-search=native={}", output.display());
    println!("cargo:rustc-link-lib=static=corptie_safe_fs");
    println!("cargo:rerun-if-env-changed=CC");
    println!("cargo:rerun-if-env-changed=AR");
}
