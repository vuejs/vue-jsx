use common::ast::RootNode;
use common::directive::Directives;
use common::expression::jsx_attribute_value_to_expression;
pub use common::options::TransformOptions;
use common::walk::WalkIdentifiers;
use common::walk_mut::WalkIdentifiersMut;
use indexmap::IndexSet;
use oxc_allocator::{Allocator, ArenaVec, CloneIn, GetAllocator, TakeIn};
use oxc_ast::ast::{
  ArrayExpressionElement, AssignmentOperator, AssignmentTarget, ComputedMemberExpression,
  Expression, IdentifierName, IdentifierReference, JSXAttribute, JSXAttributeName,
  JSXAttributeValue, JSXChild, JSXClosingElement, JSXClosingFragment, JSXElementName,
  JSXOpeningElement, JSXOpeningFragment, LogicalOperator, ObjectPropertyKind, PropertyKey,
  SpreadElement, StaticMemberExpression, Str,
};

use oxc_ast::AstKind;
use oxc_ast::builder::AstBuilder;
use oxc_semantic::{AstNodes, NodeId, Semantic};
use oxc_span::{GetSpan, SPAN, Span};
use rustc_hash::{FxHashMap as HashMap, FxHashSet as HashSet};
use std::{cell::RefCell, rc::Rc};
pub mod cache_static;
pub mod stringify_static;
pub mod transform_children;
pub mod transform_element;
pub mod transform_slot_outlet;
pub mod transform_text;
pub mod transform_transition;
pub mod utils;
pub mod v_bind;
pub mod v_for;
pub mod v_html;
pub mod v_if;
pub mod v_memo;
pub mod v_model;
pub mod v_on;
pub mod v_once;
pub mod v_show;
pub mod v_slot;
pub mod v_slots;
pub mod v_text;

use crate::ast::{ConstantTypes, NodeTypes};
use crate::transform::cache_static::cache_static;
use crate::transform::v_memo::transform_v_memo;
use crate::transform::v_slot::track_slot_scopes;
use crate::transform::{
  transform_children::transform_children, transform_element::transform_element,
  transform_text::transform_text, v_for::transform_v_for, v_if::transform_v_if,
  v_once::transform_v_once, v_slots::transform_v_slots,
};

pub struct DirectiveTransformResult<'a> {
  pub props: Vec<ObjectPropertyKind<'a>>,
  pub runtime: Option<Expression<'a>>,
  pub has_jsx: bool,
}

#[derive(Default)]
pub struct ChildrenState {
  pub has_spread: bool,
  pub has_text_like: bool,
}

pub struct TransformContext<'a> {
  pub allocator: &'a Allocator,

  pub options: &'a TransformOptions<'a>,

  pub seen: Rc<RefCell<HashSet<u32>>>,

  pub source_text: &'a str,
  pub root_node: RefCell<JSXChild<'a>>,
  pub root_assign_name: Option<&'a str>,
  /// Whether the root JSX is created in a non-render position (e.g. as a call
  /// argument or prop value) and must not participate in the enclosing block.
  pub isolate_root: bool,

  pub ast: &'a AstBuilder<'a>,
  pub constant_cache: RefCell<HashMap<Span, ConstantTypes>>,
  pub codegen_map: RefCell<HashMap<Span, NodeTypes<'a>>>,
  pub v_if_map: RefCell<HashMap<Span, (usize, Vec<Span>)>>,
  pub cache_index: RefCell<usize>,
  pub components: RefCell<IndexSet<&'a str>>,
  pub directives: RefCell<IndexSet<&'a str>>,
  pub has_slot: RefCell<bool>,
  pub reference_expressions: RefCell<HashMap<Span, bool>>,
  pub children_state: RefCell<HashMap<Span, ChildrenState>>,
}

impl<'a> TransformContext<'a> {
  pub fn new(
    node: Expression<'a>,
    options: &'a TransformOptions<'a>,
    ast: &'a AstBuilder<'a>,
  ) -> Self {
    let allocator = &options.allocator;
    let root_node_id = node.node_id();
    TransformContext::collect_scope_identifiers(options, root_node_id);

    let mut root_assign_name = None;
    let semantic = options.semantic.borrow();
    if let Some(parent_node) = match semantic.nodes().parent_kind(root_node_id) {
      AstKind::ParenthesizedExpression(exp) => {
        if let AstKind::AssignmentExpression(exp) = semantic.nodes().parent_kind(exp.node_id()) {
          Some(exp)
        } else {
          None
        }
      }
      AstKind::AssignmentExpression(exp) => Some(exp),
      _ => None,
    } {
      root_assign_name = parent_node.left.get_identifier_name();
    }

    TransformContext {
      allocator,
      seen: Rc::new(RefCell::new(HashSet::default())),
      root_node: RefCell::new(RootNode::from(
        ast,
        options,
        node,
        false,
        TransformContext::get_key(options, root_node_id),
      )),
      root_assign_name,
      isolate_root: should_isolate_root(options, root_node_id),
      source_text: *options.source_text.borrow(),
      ast,
      constant_cache: RefCell::new(HashMap::default()),
      codegen_map: RefCell::new(HashMap::default()),
      v_if_map: RefCell::new(HashMap::default()),
      cache_index: RefCell::new(0),
      components: RefCell::new(IndexSet::new()),
      directives: RefCell::new(IndexSet::new()),
      reference_expressions: RefCell::new(HashMap::default()),
      children_state: RefCell::new(HashMap::default()),
      has_slot: RefCell::new(false),
      options,
    }
  }

  pub fn transform(self) -> Expression<'a> {
    let root_node = self.root_node.as_ptr();
    unsafe {
      self.transform_node(root_node, None);
    }
    self.generate()
  }

  fn get_key(options: &'a TransformOptions<'a>, node_id: NodeId) -> Option<i32> {
    if !options.optimize {
      return None;
    }

    let semantic = options.semantic.borrow();
    let node = semantic.nodes().get_node(node_id);
    let scope_node_id = semantic.scoping().get_node_id(node.scope_id());
    let scope_node = semantic.nodes().kind(scope_node_id);
    if matches!(
      scope_node,
      AstKind::IfStatement(_) | AstKind::SwitchStatement(_)
    ) || (matches!(scope_node, AstKind::BlockStatement(_))
      && matches!(
        semantic.nodes().parent_kind(scope_node_id),
        AstKind::SwitchCase(_) | AstKind::IfStatement(_)
      ))
    {
      *options.key_index.borrow_mut() += 1;
      return Some(*options.key_index.borrow());
    }

    for ancestor in semantic.nodes().ancestors(node_id) {
      if ancestor.id() == scope_node_id
        || matches!(
          ancestor.kind(),
          AstKind::JSXElement(_) | AstKind::JSXFragment(_)
        )
      {
        break;
      }
      match ancestor.kind() {
        AstKind::IfStatement(_) => {
          *options.key_index.borrow_mut() += 1;
          return Some(*options.key_index.borrow());
        }
        AstKind::ConditionalExpression(condition_exp)
          if !matches!(
            semantic.nodes().parent_kind(condition_exp.node_id()),
            AstKind::JSXExpressionContainer(_)
          ) =>
        {
          *options.key_index.borrow_mut() += 1;
          return Some(*options.key_index.borrow());
        }
        _ => {}
      }
    }
    None
  }

  fn collect_scope_identifiers(options: &'a TransformOptions<'a>, node_id: NodeId) {
    if !options.optimize {
      return;
    }
    let semantic = options.semantic.borrow();
    for scope_id in semantic
      .scoping()
      .scope_ancestors(semantic.nodes().get_node(node_id).scope_id())
    {
      if scope_id == semantic.scoping().root_scope_id() {
        return;
      }
      let node_id = semantic.scoping().get_node_id(scope_id);
      let scope_node = semantic.nodes().get_node(node_id);
      let scope_span = scope_node.span();
      if options
        .scope_identifiers_map
        .borrow()
        .get(&scope_span)
        .is_some()
      {
        return;
      }
      if match semantic.nodes().parent_kind(node_id) {
        AstKind::CallExpression(call_exp) => call_exp
          .callee_name()
          .is_some_and(|name| ["defineComponent", "defineCustomElement"].contains(&name)),
        AstKind::ObjectProperty(prop) => {
          is_setup_of_define_call(prop.node_id(), &prop.key, &semantic)
        }
        // object methods (`setup() {}`) are their own node kind since oxc 0.161
        AstKind::ObjectMethodProperty(prop) => {
          is_setup_of_define_call(prop.node_id(), &prop.key, &semantic)
        }
        _ => false,
      } {
        continue;
      }

      let mut identifiers = vec![];
      let mut add_identifiers = |id: &str| {
        let name = id as *const str;
        identifiers.push(unsafe { &*name });
        options
          .identifiers
          .borrow_mut()
          .entry(unsafe { &*name })
          .and_modify(|v| *v += 1)
          .or_insert(1);
      };
      if matches!(
        scope_node.kind(),
        AstKind::ArrowFunctionExpression(_)
          | AstKind::Function(_)
          | AstKind::ForStatement(_)
          | AstKind::ForInStatement(_)
          | AstKind::ForOfStatement(_)
          | AstKind::BlockStatement(_)
      ) {
        for id in semantic.scoping().get_bindings(scope_id) {
          add_identifiers(id.0);
        }
      }
      options
        .scope_identifiers_map
        .borrow_mut()
        .insert(scope_span, (true, identifiers));
    }
  }

  pub fn hoist(&self, exp: &mut Expression<'a>) -> Expression<'a> {
    if !self.options.optimize {
      return exp.take_in(&self.allocator);
    }
    let span = exp.span();
    self
      .options
      .hoists
      .borrow_mut()
      .push(exp.take_in(&self.allocator));
    Expression::new_identifier(
      span,
      Str::from_str_in(
        &format!("_hoisted_{}", self.options.hoists.borrow().len()),
        self.ast,
      ),
      self.ast,
    )
  }

  pub fn cache(
    &self,
    value: Expression<'a>,
    is_v_node: bool,
    in_v_once: bool,
    need_array_spread: bool,
  ) -> Expression<'a> {
    if !self.options.optimize {
      return value;
    }
    let ast = self.ast;
    let index = *self.cache_index.borrow();
    let cache = ComputedMemberExpression::boxed(
      SPAN,
      Expression::new_identifier(SPAN, Str::new_const("_cache"), ast),
      Expression::new_identifier(SPAN, Str::from_str_in(&index.to_string(), ast), ast),
      false,
      ast,
    );
    let mut assing_expression = Expression::new_parenthesized_expression(
      SPAN,
      Expression::new_assignment_expression(
        SPAN,
        AssignmentOperator::Assign,
        AssignmentTarget::ComputedMemberExpression(cache.clone_in(ast.allocator())),
        value,
        ast,
      ),
      ast,
    );
    if is_v_node {
      let mut arguments = ArenaVec::from_value_in(
        Expression::new_numeric_literal(SPAN, -1_f64, None, ast).into(),
        ast,
      );
      if in_v_once {
        arguments.push(Expression::new_boolean_literal(SPAN, true, ast).into());
      }
      assing_expression = Expression::new_sequence_expression(
        SPAN,
        ArenaVec::from_array_in(
          [
            Expression::new_call_expression(
              SPAN,
              Expression::new_identifier(
                SPAN,
                Str::from_str_in(self.options.helper("_setBlockTracking"), ast),
                ast,
              ),
              None,
              arguments,
              false,
              ast,
            ),
            Expression::new_assignment_expression(
              SPAN,
              AssignmentOperator::Assign,
              AssignmentTarget::StaticMemberExpression(StaticMemberExpression::boxed(
                SPAN,
                assing_expression,
                IdentifierName::new(SPAN, "cacheIndex", ast),
                false,
                ast,
              )),
              Expression::new_numeric_literal(SPAN, index as f64, None, ast),
              ast,
            ),
            Expression::new_call_expression(
              SPAN,
              Expression::new_identifier(
                SPAN,
                Str::from_str_in(self.options.helper("_setBlockTracking"), ast),
                ast,
              ),
              None,
              ArenaVec::from_value_in(
                Expression::new_numeric_literal(SPAN, 1_f64, None, ast).into(),
                ast,
              ),
              false,
              ast,
            ),
            Expression::ComputedMemberExpression(cache.clone_in(ast.allocator())),
          ],
          ast,
        ),
        ast,
      );
    }
    let exp = Expression::new_logical_expression(
      SPAN,
      Expression::ComputedMemberExpression(cache),
      LogicalOperator::Or,
      assing_expression,
      ast,
    );
    *self.cache_index.borrow_mut() += 1;
    if need_array_spread {
      Expression::new_array_expression(
        SPAN,
        ArenaVec::from_value_in(
          ArrayExpressionElement::SpreadElement(SpreadElement::boxed(SPAN, exp, ast)),
          ast,
        ),
        ast,
      )
    } else {
      exp
    }
  }

  pub fn wrap_fragment(&self, mut node: Expression<'a>, span: Span) -> JSXChild<'a> {
    let ast = self.ast;
    if let Expression::JSXFragment(node) = node {
      JSXChild::Fragment(node)
    } else if let Expression::JSXElement(node) = &mut node
      && node
        .opening_element
        .name
        .get_identifier_name()
        .is_some_and(|name| name == "template")
    {
      let name = JSXElementName::new_identifier(
        node.span,
        Str::from_str_in(self.options.helper("_Fragment"), ast),
        ast,
      );
      JSXChild::new_fragment(
        span,
        JSXOpeningFragment::new(SPAN, ast),
        ArenaVec::from_value_in(
          JSXChild::new_element(
            node.span,
            JSXOpeningElement::boxed(
              node.opening_element.span,
              name.clone_in(ast.allocator()),
              None,
              node.opening_element.attributes.take_in(&self.allocator),
              ast,
            ),
            node.children.take_in(&self.allocator),
            node
              .closing_element
              .take()
              .map(|e| JSXClosingElement::boxed(e.span, name, ast)),
            ast,
          ),
          ast,
        ),
        JSXClosingFragment::new(SPAN, ast),
        ast,
      )
    } else {
      JSXChild::new_fragment(
        span,
        JSXOpeningFragment::new(SPAN, ast),
        ArenaVec::from_value_in(
          match node {
            Expression::JSXElement(node) => JSXChild::Element(node),
            Expression::JSXFragment(node) => JSXChild::Fragment(node),
            _ => JSXChild::new_expression_container(SPAN, node.into(), ast),
          },
          ast,
        ),
        JSXClosingFragment::new(SPAN, ast),
        ast,
      )
    }
  }

  pub fn jsx_attribute_value_to_expression(
    &'a self,
    value: &mut JSXAttributeValue<'a>,
  ) -> Option<Expression<'a>> {
    match value {
      JSXAttributeValue::ExpressionContainer(container) => container
        .expression
        .as_expression_mut()
        .map(|expression| self.process_expression(expression).0),
      _ => jsx_attribute_value_to_expression(value, self.ast),
    }
  }

  pub fn process_expression(
    &'a self,
    exp: &mut Expression<'a>,
  ) -> (Expression<'a>, bool, bool, bool) {
    let span = exp.span();
    let mut value = if exp.is_literal() {
      exp.clone_in(self.allocator)
    } else {
      exp.take_in(&self.allocator)
    };
    let mut has_ref = false;
    let mut has_scope_ref = !self.options.optimize;
    let has_scope_ref_ptr = &mut has_scope_ref as *mut _;
    let has_ref_ptr = &mut has_ref as *mut bool;
    let mut walk_identifiers = WalkIdentifiersMut::new(
      Box::new(move |id, _| {
        if self.options.optimize
          && self
            .options
            .identifiers
            .borrow()
            .get(id.name.as_str())
            .is_some()
        {
          *unsafe { &mut *has_scope_ref_ptr } = true;
          self.add_slot_scopes(id);
        }
        *unsafe { &mut *has_ref_ptr } = true;
        None
      }),
      self.options,
    );
    walk_identifiers.visit(&mut value);
    let has_this = walk_identifiers.has_this;
    let has_jsx = walk_identifiers.has_jsx;
    if has_this {
      has_ref = true;
    };
    self
      .reference_expressions
      .borrow_mut()
      .insert(span, has_ref);
    (value, has_scope_ref, has_this, has_jsx)
  }

  fn add_slot_scopes(&self, id: &IdentifierReference) {
    let slot_scopes = &mut self.options.slot_scopes.borrow_mut();
    for value in slot_scopes.values_mut().rev() {
      if value.identifiers.contains(&id.name.as_str()) {
        break;
      } else {
        value.dynamic = true;
      }
    }
  }

  pub fn add_identifiers(&'a self, exp: &Option<&Expression<'a>>) -> Vec<&'a str> {
    let Some(exp) = exp else { return vec![] };
    let identifiers = self.options.identifiers.as_ptr();
    let mut ids = vec![];
    let ids_ptr = &mut ids as *mut Vec<&str>;
    WalkIdentifiers::new(
      Box::new(move |id, _, _| {
        let name = id.name.as_str();
        unsafe { &mut *ids_ptr }.push(name);
        unsafe { &mut *identifiers }
          .entry(name)
          .and_modify(|v| *v += 1)
          .or_insert(1);
      }),
      self.options,
    )
    .visit(exp);
    ids
  }

  /// # SAFETY
  pub unsafe fn transform_node(
    self: &TransformContext<'a>,
    node: *mut JSXChild<'a>,
    parent_node: Option<&mut JSXChild<'a>>,
  ) {
    unsafe {
      let mut exit_fns = vec![];

      let mut directives = Directives::default();
      let is_root = RootNode::is_root(&*node);
      if !is_root {
        let context = self as *const TransformContext;
        let parent_node = parent_node.unwrap() as *mut JSXChild;
        if let JSXChild::Element(element) = &mut *node {
          directives = Directives::new(element, self.options);
          if (directives.v_if.is_some()
            || directives.v_else_if.is_some()
            || directives.v_else.is_some())
            && !(directives.is_template && directives.v_slot.is_some())
            && let Some(on_exit) =
              transform_v_if(&mut directives, node, &*context, &mut *parent_node)
          {
            exit_fns.push(on_exit);
          };

          if directives.v_once.is_some()
            && let Some(on_exit) = transform_v_once(&mut directives, node, &*context)
          {
            exit_fns.push(on_exit);
          };

          if directives.v_memo.is_some()
            && let Some(on_exit) = transform_v_memo(&mut directives, node, &*context)
          {
            exit_fns.push(on_exit);
          };

          if directives.v_for.is_some()
            && !(directives.is_template && directives.v_slot.is_some())
            && let Some(on_exit) = transform_v_for(&mut directives, node, &*context)
          {
            exit_fns.push(on_exit);
          };

          if directives.v_slot.is_none()
            && let Some(on_exit) = transform_v_slots(&mut directives, node, &*context)
          {
            exit_fns.push(on_exit);
          };
        }

        if !directives.is_template {
          if let Some(on_exit) =
            transform_element(&mut directives, node, &*context, &mut *parent_node)
          {
            exit_fns.push(on_exit);
          };
        }

        if let Some(on_exit) = track_slot_scopes(&mut directives, node, &*parent_node, &*context) {
          exit_fns.push(on_exit);
        };

        if let Some(on_exit) = transform_text(&directives, node, &*context) {
          exit_fns.push(on_exit);
        };
      }

      transform_children(&directives, &mut *node, self);

      let mut i = exit_fns.len();
      while i > 0 {
        i -= 1;
        let on_exit = exit_fns.pop().unwrap();
        on_exit();
      }

      if is_root {
        cache_static(&mut *node, self, &mut self.codegen_map.borrow_mut());
      }
    }
  }
}

/// `setup() {}` declared directly inside a `defineComponent` / `defineCustomElement` call.
fn is_setup_of_define_call<'a>(
  node_id: NodeId,
  key: &PropertyKey<'a>,
  semantic: &Semantic<'a>,
) -> bool {
  if let PropertyKey::StaticIdentifier(key) = key
    && key.name.eq("setup")
    && let Some(AstKind::CallExpression(call_exp)) = semantic.nodes().ancestor_kinds(node_id).nth(1)
  {
    call_exp
      .callee_name()
      .is_some_and(|name| ["defineComponent", "defineCustomElement"].contains(&name))
  } else {
    false
  }
}

fn is_slot_attribute(attr: &JSXAttribute) -> bool {
  match &attr.name {
    JSXAttributeName::Identifier(name) => name.name.as_str().starts_with("v-slot"),
    JSXAttributeName::NamespacedName(name) => name.namespace.name.as_str().starts_with("v-slot"),
  }
}

fn enclosing_function<'a>(nodes: &AstNodes<'a>, node_id: NodeId) -> Option<NodeId> {
  let mut current = node_id;
  loop {
    let parent = nodes.parent_node(current);
    if parent.id() == current {
      return None;
    }
    match parent.kind() {
      AstKind::Function(_) | AstKind::ArrowFunctionExpression(_) => return Some(parent.id()),
      AstKind::Program(_) => return None,
      _ => current = parent.id(),
    }
  }
}

/// Whether an object literal is used as a slot definition object, either as
/// JSX children (`{{ default: () => ... }}`) or via `v-slots`.
fn object_in_slot_position<'a>(nodes: &AstNodes<'a>, object_node_id: NodeId) -> bool {
  let mut current = object_node_id;
  loop {
    let parent = nodes.parent_node(current);
    if parent.id() == current {
      return false;
    }
    match parent.kind() {
      AstKind::ParenthesizedExpression(_)
      | AstKind::TSAsExpression(_)
      | AstKind::TSSatisfiesExpression(_)
      | AstKind::TSNonNullExpression(_)
      | AstKind::TSTypeAssertion(_)
      | AstKind::TSInstantiationExpression(_)
      | AstKind::ConditionalExpression(_)
      | AstKind::LogicalExpression(_)
      | AstKind::SequenceExpression(_) => current = parent.id(),
      AstKind::JSXExpressionContainer(_) => {
        let grandparent = nodes.parent_node(parent.id());
        return match grandparent.kind() {
          AstKind::JSXElement(_) | AstKind::JSXFragment(_) => true,
          AstKind::JSXAttribute(attr) => is_slot_attribute(attr),
          _ => false,
        };
      }
      AstKind::JSXAttribute(attr) => return is_slot_attribute(attr),
      _ => return false,
    }
  }
}

fn node_contains<'a>(nodes: &AstNodes<'a>, ancestor: NodeId, mut node: NodeId) -> bool {
  loop {
    if node == ancestor {
      return true;
    }
    let parent = nodes.parent_node(node);
    if parent.id() == node {
      return false;
    }
    node = parent.id();
  }
}

/// Whether a function expression/declaration is in a position where it is used
/// as a stable render root (component render function, setup return value,
/// component definition, ...). Such roots keep block optimization.
fn function_is_render_root<'a>(nodes: &AstNodes<'a>, fn_id: NodeId, root_node_id: NodeId) -> bool {
  let mut parent = nodes.parent_node(fn_id);
  while matches!(
    parent.kind(),
    AstKind::ParenthesizedExpression(_)
      | AstKind::TSAsExpression(_)
      | AstKind::TSSatisfiesExpression(_)
      | AstKind::TSNonNullExpression(_)
      | AstKind::TSTypeAssertion(_)
      | AstKind::TSInstantiationExpression(_)
  ) {
    parent = nodes.parent_node(parent.id());
  }
  match parent.kind() {
    AstKind::Program(_)
    | AstKind::VariableDeclarator(_)
    | AstKind::ExportDefaultDeclaration(_)
    | AstKind::ExportNamedDeclaration(_)
    | AstKind::ReturnStatement(_)
    | AstKind::ObjectMethodProperty(_)
    | AstKind::MethodDefinition(_) => true,
    AstKind::JSXExpressionContainer(_) => {
      let grandparent = nodes.parent_node(parent.id());
      matches!(
        grandparent.kind(),
        AstKind::JSXElement(_) | AstKind::JSXFragment(_)
      )
    }
    AstKind::ObjectProperty(prop) => {
      if let PropertyKey::StaticIdentifier(key) = &prop.key
        && matches!(key.name.as_str(), "render" | "setup")
      {
        return true;
      }
      let object_node = nodes.parent_node(parent.id());
      object_in_slot_position(nodes, object_node.id())
    }
    AstKind::ExpressionStatement(_) | AstKind::AssignmentExpression(_) => {
      enclosing_function(nodes, parent.id()).is_none()
    }
    AstKind::CallExpression(call) => {
      if node_contains(nodes, call.callee.node_id(), root_node_id) {
        return true;
      }
      call.callee_name().is_some_and(|name| {
        matches!(
          name.as_ref(),
          "defineComponent"
            | "defineCustomElement"
            | "defineVaporComponent"
            | "defineVaporCustomElement"
            | "defineVaporSSRComponent"
            | "_defineVaporSSRComponent"
        )
      })
    }
    _ => false,
  }
}

/// A JSX root that is only produced as a value in a non-render expression
/// (call argument, prop value, assignment, object literal, ...) is evaluated
/// eagerly while a parent render block may be open. Its block must not be
/// collected into that enclosing block and its static content cannot rely on
/// block-tree patch optimizations, so codegen isolates it with
/// `setBlockTracking(-1)`.
fn should_isolate_root(options: &TransformOptions, root_node_id: NodeId) -> bool {
  if !options.optimize || options.ssr {
    return false;
  }
  let semantic = options.semantic.borrow();
  let nodes = semantic.nodes();
  let mut current = root_node_id;
  loop {
    let parent = nodes.parent_node(current);
    if parent.id() == current {
      return false;
    }
    match parent.kind() {
      AstKind::ParenthesizedExpression(_)
      | AstKind::TSAsExpression(_)
      | AstKind::TSSatisfiesExpression(_)
      | AstKind::TSNonNullExpression(_)
      | AstKind::TSTypeAssertion(_)
      | AstKind::TSInstantiationExpression(_)
      | AstKind::AwaitExpression(_)
      | AstKind::ChainExpression(_)
      | AstKind::ConditionalExpression(_)
      | AstKind::LogicalExpression(_)
      | AstKind::SequenceExpression(_)
      | AstKind::ArrayExpression(_)
      | AstKind::ObjectExpression(_)
      | AstKind::AssignmentExpression(_) => {
        current = parent.id();
      }
      AstKind::ArrowFunctionExpression(_) | AstKind::Function(_) => {
        return !function_is_render_root(nodes, parent.id(), root_node_id);
      }
      AstKind::ReturnStatement(_) => {
        let Some(fn_id) = enclosing_function(nodes, parent.id()) else {
          return false;
        };
        return !function_is_render_root(nodes, fn_id, root_node_id);
      }
      AstKind::JSXExpressionContainer(_) => {
        let grandparent = nodes.parent_node(parent.id());
        return match grandparent.kind() {
          AstKind::JSXElement(_) | AstKind::JSXFragment(_) => false,
          AstKind::JSXAttribute(attr) => !is_slot_attribute(attr),
          _ => false,
        };
      }
      AstKind::JSXElement(_)
      | AstKind::JSXFragment(_)
      | AstKind::JSXAttribute(_)
      | AstKind::JSXSpreadAttribute(_)
      | AstKind::JSXSpreadChild(_) => return false,
      AstKind::CallExpression(call) => {
        if node_contains(nodes, call.callee.node_id(), root_node_id) {
          return false;
        }
        if call.callee_name().is_some_and(|name| {
          matches!(
            name.as_ref(),
            "defineComponent"
              | "defineCustomElement"
              | "defineVaporComponent"
              | "defineVaporCustomElement"
              | "defineVaporSSRComponent"
              | "_defineVaporSSRComponent"
          )
        }) {
          return false;
        }
        return true;
      }
      AstKind::NewExpression(_) => return true,
      AstKind::ObjectProperty(prop) => {
        if let PropertyKey::StaticIdentifier(key) = &prop.key
          && matches!(key.name.as_str(), "render" | "setup")
        {
          return false;
        }
        let object_node = nodes.parent_node(parent.id());
        if object_in_slot_position(nodes, object_node.id()) {
          return false;
        }
        return true;
      }
      AstKind::ObjectMethodProperty(_) | AstKind::MethodDefinition(_) => return false,
      AstKind::VariableDeclarator(_) => return false,
      AstKind::ExportDefaultDeclaration(_) | AstKind::ExportNamedDeclaration(_) => return false,
      AstKind::ExpressionStatement(_) => {
        let Some(fn_id) = enclosing_function(nodes, parent.id()) else {
          return false;
        };
        return !function_is_render_root(nodes, fn_id, root_node_id);
      }
      _ => return false,
    }
  }
}
