use std::cell::RefCell;

use compiler::{TransformOptions, transform};
use insta::assert_snapshot;
use oxc_span::Span;

#[test]
fn parse_errors_are_reported() {
  let errors = RefCell::new(Vec::new());
  transform(
    "const _c = () => <div><b></div>",
    Some(TransformOptions {
      on_error: Box::new(|message, span| {
        errors.borrow_mut().push((message, span));
      }),
      ..Default::default()
    }),
  );
  let errors = errors.into_inner();
  assert_eq!(errors.len(), 2);
  assert_snapshot!(errors[0].0, @"Expected corresponding JSX closing tag for 'b'.");
  assert_ne!(errors[0].1, Span::default());
}

#[test]
fn semantic_errors_are_reported() {
  let errors = RefCell::new(Vec::new());
  transform(
    "const a = 1; const a = 2;",
    Some(TransformOptions {
      on_error: Box::new(|message, span| {
        errors.borrow_mut().push((message, span));
      }),
      ..Default::default()
    }),
  );
  let errors = errors.into_inner();
  assert_eq!(errors.len(), 1);
  assert_snapshot!(errors[0].0, @"Identifier `a` has already been declared");
  assert_ne!(errors[0].1, Span::default());
}

#[test]
fn semantic_syntax_errors_are_reported() {
  let errors = RefCell::new(Vec::new());
  transform(
    "export { missing };",
    Some(TransformOptions {
      on_error: Box::new(|message, span| {
        errors.borrow_mut().push((message, span));
      }),
      ..Default::default()
    }),
  );
  assert_eq!(errors.into_inner().len(), 1);
}

#[test]
fn no_diagnostics_on_valid_source() {
  let errors = RefCell::new(Vec::new());
  let code = transform(
    "const _c = () => <div>{foo}</div>",
    Some(TransformOptions {
      on_error: Box::new(|message, span| {
        errors.borrow_mut().push((message, span));
      }),
      ..Default::default()
    }),
  )
  .code;
  assert!(errors.into_inner().is_empty());
  assert!(!code.is_empty());
}

#[test]
fn hmr_and_ssr_helpers_do_not_redeclare_user_bindings() {
  for (source, ssr, vapor) in [
    (
      "const _defineHmrComponent = 0; export const App = () => <div />",
      false,
      false,
    ),
    (
      "const _defineVaporHmrComponent = 0; export const App = () => <div />",
      false,
      true,
    ),
    (
      "const ssrRegisterHelper = 0, _ssrRegisterHelper = 1, _ssrRegisterHelper$1 = 2,
       _defineVaporSSRComponent = 3; export const App = defineVaporComponent(() => <div />)",
      true,
      false,
    ),
  ] {
    let code = transform(
      source,
      Some(TransformOptions {
        hmr: napi::Either::A(!ssr),
        ssr,
        vapor,
        ..Default::default()
      }),
    )
    .code;
    // Duplicate imports only surface when the generated module is parsed again.
    let allocator = oxc_allocator::Allocator::default();
    let parsed = oxc_parser::Parser::new(&allocator, &code, oxc_span::SourceType::mjs()).parse();
    assert!(parsed.diagnostics.is_empty(), "{code}");
    let result = oxc_semantic::SemanticBuilder::new()
      .with_check_syntax_error(true)
      .build(&parsed.program);
    assert!(result.diagnostics.is_empty(), "{code}");
    let scopes = result.semantic.scoping();
    for name in scopes
      .symbol_ids()
      .filter(|&id| scopes.symbol_flags(id).is_import())
    {
      assert!(
        scopes.get_resolved_references(name).next().is_some(),
        "{code}"
      );
    }
  }
}

#[test]
fn validation_errors_are_reported() {
  let errors = RefCell::new(Vec::new());
  transform(
    "const _c = () => <input v-model={a + b} />",
    Some(TransformOptions {
      on_error: Box::new(|message, span| {
        errors.borrow_mut().push((message, span));
      }),
      ..Default::default()
    }),
  );
  let errors = errors.into_inner();
  assert_eq!(errors.len(), 1);
  assert_snapshot!(
    errors[0].0,
    @"v-model value must be a valid JavaScript member expression."
  );
  assert_ne!(errors[0].1, Span::default());
}
