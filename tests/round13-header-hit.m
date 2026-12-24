// Test-only AppKit probe. Ask the frame which view receives an actual window point.
// Neither elementsFromPoint nor a renderer mouse event can answer this question.
#import <AppKit/AppKit.h>
#include <node_api.h>

static napi_value hit(napi_env env, napi_callback_info info) {
  napi_value args[3], result;
  size_t count = 3, size;
  void *bytes;
  double x, y;
  napi_get_cb_info(env, info, &count, args, NULL, NULL);
  if (count != 3 || napi_get_buffer_info(env, args[0], &bytes, &size) != napi_ok ||
      size != sizeof(NSView *) || napi_get_value_double(env, args[1], &x) != napi_ok ||
      napi_get_value_double(env, args[2], &y) != napi_ok) {
    napi_throw_type_error(env, NULL, "Expected a native view handle and content coordinates");
    return NULL;
  }
  NSView *view = *(NSView **)bytes;
  NSView *frame = view.window.contentView.superview;
  NSView *target = [frame hitTest:NSMakePoint(x, NSHeight(frame.bounds) - y)];
  napi_get_boolean(env, target && target == frame && view.window.movable, &result);
  return result;
}

NAPI_MODULE_INIT() {
  napi_value fn;
  napi_create_function(env, "hit", NAPI_AUTO_LENGTH, hit, NULL, &fn);
  return fn;
}
