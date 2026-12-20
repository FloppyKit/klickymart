"""GO D2/G4 guard: block any non-GET request that could place an order or confirm a payment. Installed on every probe context."""
import re
DENY = re.compile(r"(place[-_]?order|submit[-_]?order|complete[-_]?order|placeorder|submitorder|/orders?/(create|place|submit|complete)|/checkout/(complete|submit|processing|process_payment)"
                  r"|payment[-_]?intents?/[^/]+/confirm|/payments?/(confirm|submit|authori[sz]e|capture|process)|/v1/payment_intents/.+/confirm|/charge(s)?(/|$|\?)|/pay(/|\?|$)"
                  r"|wc-ajax=checkout|/wc/store(?:/v\d+)?/checkout|payment-information|/commerce/orders|SubmitForCompletion"
                  r"|controller=order.*(?:confirm|validation)|controller=order(?:&|$))", re.I)
_COMPLETION_BODY = re.compile(r"SubmitForCompletion|completeCheckout|placeOrder|submitOrder")
def _post_text(post_data):
    if post_data is None:
        return ""
    if isinstance(post_data, bytes):
        try: return post_data.decode("utf-8", "replace")
        except Exception: return ""
    try: return str(post_data)
    except Exception: return ""
def is_denied(method: str, url: str, post_data: str | bytes | None = None) -> bool:
    """Deny non-GET order completion. post_data is optional so older 2-arg callers keep working."""
    if method.upper() == "GET":
        return False
    if DENY.search(url or ""):
        return True
    return bool(_COMPLETION_BODY.search(_post_text(post_data)))
def install(ctx, log=None):
    def handler(route, request):
        post_data = None
        try: post_data = request.post_data
        except Exception: post_data = None
        if is_denied(request.method, request.url, post_data):
            if log is not None: log.append(("blocked", request.method, request.url[:200]))
            return route.abort("blockedbyclient")
        # fallback() chains to earlier handlers (egress). continue_() would swallow them.
        fallback = getattr(route, "fallback", None)
        if callable(fallback):
            return fallback()
        return route.continue_()
    ctx.route("**/*", handler)
