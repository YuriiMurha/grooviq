use std::{fs, path::Path};
use syn::{ExprStruct, ImplItem, Item, Type, UseTree, ext::IdentExt, visit::Visit};

#[test]
fn native_event_boundary_routes_emission_through_the_typed_bridge() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut violations = Vec::new();
    scan(&root, &root.join("events.rs"), &mut violations).unwrap();
    violations.sort();
    assert!(
        violations.is_empty(),
        "Use a typed Event<P> from events.rs instead of tauri::Emitter in: {violations:#?}"
    );
}

#[test]
fn native_event_boundary_requires_event_registry() {
    let bridge = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/events.rs");
    let source = fs::read_to_string(&bridge).unwrap();
    assert!(
        !constructs_event(&source)
            .unwrap_or_else(|error| panic!("parse {}: {error}", bridge.display())),
        "Handwritten Event<P> construction in {}. Use events! to declare typed events.",
        bridge.display()
    );
}

fn constructs_event(source: &str) -> syn::Result<bool> {
    let mut detector = EventConstruction::default();
    detector.visit_file(&syn::parse_file(source)?);
    Ok(detector.found)
}

#[derive(Default)]
struct EventConstruction {
    found: bool,
    in_event_impl: bool,
}

impl<'ast> Visit<'ast> for EventConstruction {
    fn visit_item_impl(&mut self, implementation: &'ast syn::ItemImpl) {
        let enclosing_event_impl = self.in_event_impl;
        self.in_event_impl = matches!(
            implementation.self_ty.as_ref(),
            Type::Path(ty) if ty.qself.is_none() && is_event_path(&ty.path)
        );
        syn::visit::visit_item_impl(self, implementation);
        self.in_event_impl = enclosing_event_impl;
    }

    fn visit_expr_struct(&mut self, expression: &'ast ExprStruct) {
        self.found |= is_event_path(&expression.path)
            || (self.in_event_impl
                && expression.qself.is_none()
                && expression.path.is_ident("Self"));
        syn::visit::visit_expr_struct(self, expression);
    }
}

// This bridge-only check follows written types, without name resolution or macro expansion.
fn is_event_path(path: &syn::Path) -> bool {
    path.segments
        .last()
        .is_some_and(|segment| segment.ident.unraw() == "Event")
}

fn scan(directory: &Path, bridge: &Path, violations: &mut Vec<String>) -> std::io::Result<()> {
    for entry in fs::read_dir(directory)? {
        let entry = entry?;
        let path = entry.path();
        if entry.file_type()?.is_dir() {
            scan(&path, bridge, violations)?;
        } else if path.extension().is_some_and(|ext| ext == "rs")
            && uses_raw_emitter(&fs::read_to_string(&path)?, path == bridge)
                .unwrap_or_else(|error| panic!("parse {}: {error}", path.display()))
        {
            violations.push(path.display().to_string());
        }
    }
    Ok(())
}

// Keep the raw trait out of scope so a dot call can only use a typed event.
// This checks source paths and imports, without Rust name resolution or macro expansion.
fn uses_raw_emitter(source: &str, bridge_file: bool) -> syn::Result<bool> {
    let mut detector = RawEmitter::default();
    for item in &syn::parse_file(source)?.items {
        if bridge_file
            && let Item::Impl(implementation) = item
            && implementation.trait_.is_none()
            && let Type::Path(ty) = implementation.self_ty.as_ref()
            && ty.qself.is_none()
            && ty.path.segments.len() == 1
            && ty.path.segments[0].ident == "Event"
        {
            // Only the top-level inherent Event<P>::emit endpoint may access the trait.
            detector.visit_generics(&implementation.generics);
            detector.visit_type(&implementation.self_ty);
            for member in &implementation.items {
                match member {
                    ImplItem::Fn(method) if method.sig.ident == "emit" => {
                        detector.visit_signature(&method.sig);
                    }
                    _ => detector.visit_impl_item(member),
                }
            }
        } else {
            detector.visit_item(item);
        }
    }
    Ok(detector.found)
}

#[derive(Default)]
struct RawEmitter {
    found: bool,
}

impl<'ast> Visit<'ast> for RawEmitter {
    fn visit_item_use(&mut self, item: &'ast syn::ItemUse) {
        self.found |= imports_raw_emitter(&item.tree);
    }

    fn visit_path(&mut self, path: &'ast syn::Path) {
        let mut segments = path.segments.iter();
        self.found |= segments.next().is_some_and(|part| part.ident == "tauri")
            && segments.next().is_some_and(|part| part.ident == "Emitter");
        syn::visit::visit_path(self, path);
    }
}

fn imports_raw_emitter(tree: &UseTree) -> bool {
    match tree {
        UseTree::Group(group) => group.items.iter().any(imports_raw_emitter),
        UseTree::Path(path) if path.ident == "tauri" => imports_emitter_member(&path.tree),
        _ => false,
    }
}

fn imports_emitter_member(tree: &UseTree) -> bool {
    match tree {
        UseTree::Group(group) => group.items.iter().any(imports_emitter_member),
        UseTree::Name(name) => name.ident == "Emitter",
        UseTree::Rename(rename) => rename.ident == "Emitter",
        UseTree::Glob(_) => true,
        UseTree::Path(_) => false,
    }
}

#[test]
fn native_event_boundary_detects_raw_trait_imports_and_paths() {
    for source in [
        r#"use tauri::Emitter; fn f(app: &tauri::AppHandle) { let _ = app.emit("raw", ()); }"#,
        "use ::{tauri::{self, AppHandle, {Emitter as _}}};",
        "mod nested { use tauri::Emitter as RawEmitter; }",
        "use tauri::*;",
        r#"fn f(app: &tauri::AppHandle) { let _ = ::tauri::Emitter::emit(app, "raw", ()); }"#,
        r#"fn f(app: &tauri::AppHandle) { let _ = <tauri::AppHandle as tauri::Emitter<_>>::emit(app, "raw", ()); }"#,
    ] {
        assert!(uses_raw_emitter(source, false).unwrap(), "{source}");
    }

    let typed = r#"
        use tauri::{AppHandle, Manager};
        use another_crate::{Emitter, tauri::Emitter as OtherEmitter};
        fn f(app: &AppHandle, unrelated: OtherEmitter) {
            crate::events::CLOSE_REQUESTED.emit(app, ());
            unrelated.emit("raw", ());
            // tauri::Emitter
            let _ = "tauri::Emitter::emit";
        }
    "#;
    assert!(!uses_raw_emitter(typed, false).unwrap());
}

#[test]
fn native_event_boundary_exempts_only_the_typed_bridge_method() {
    let bridge = r#"
        impl<P: Serialize + Clone> Event<P> {
            fn emit(&self, app: &tauri::AppHandle, payload: P) {
                use tauri::Emitter;
                let _ = app.emit(self.name, payload);
            }
        }
    "#;
    assert!(!uses_raw_emitter(bridge, true).unwrap());
    assert!(uses_raw_emitter(bridge, false).unwrap());
    for extra in [
        "use tauri::Emitter;",
        r#"fn other(app: &tauri::AppHandle) { let _ = tauri::Emitter::emit(app, "raw", ()); }"#,
        "impl<P> Event<P> { fn other() { use tauri::Emitter; } }",
        "impl Other { fn emit() { use tauri::Emitter; } }",
        "impl<P: tauri::Emitter<Runtime>> Event<P> { fn emit() {} }",
        "impl<P> Event<P> { fn emit<T: tauri::Emitter<Runtime>>() {} }",
    ] {
        assert!(uses_raw_emitter(&format!("{bridge}\n{extra}"), true).unwrap());
    }
}

#[test]
fn native_event_boundary_detects_handwritten_event_construction() {
    for source in [
        r#"const MANUAL: Event<()> = Event { name: "manual", payload: PhantomData };"#,
        r#"
        #[cfg(target_os = "windows")]
        mod nested {
            const MANUAL: super::Event<()> = super::Event { name: "manual", payload: PhantomData };
        }
        "#,
        r#"const MANUAL: Event<()> = crate::events::r#Event { name: "manual", payload: PhantomData };"#,
        r#"
        impl<P> crate::events::Event<P> {
            const fn new(name: &'static str) -> Self {
                Self { name, payload: PhantomData }
            }
        }
        const MANUAL: Event<()> = Event::new("manual");
        "#,
        r#"
        impl<P> Event<P> {
            fn new() -> Self {
                impl Other { fn new() -> Self { Self { code: 1 } } }
                Self { name: "manual", payload: PhantomData }
            }
        }
        "#,
    ] {
        assert!(constructs_event(source).unwrap(), "{source}");
    }

    let registry = r#"
        macro_rules! events {
            ($(#[$attr:meta])* $constant:ident: $payload:ty = $name:literal;) => {
                $(#[$attr])*
                const $constant: Event<$payload> = Event { name: $name, payload: PhantomData };
            };
        }
        events! { #[cfg(feature = "ipc-contract")] ENABLED: () = "enabled"; }
        const NOTICE: Notice = Notice { code: 1 };
        fn forward(event: Event<()>) -> Event<()> { event }
        impl Notice { fn new() -> Self { Self { code: 1 } } }
        impl<P> Event<P> {
            fn forward(self) -> Self {
                impl Other { fn new() -> Self { Self { code: 1 } } }
                self
            }
        }
    "#;
    assert!(!constructs_event(registry).unwrap());
}
