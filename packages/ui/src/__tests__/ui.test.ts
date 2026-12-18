import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryStorageAdapter, type GrigoraCommerce, type PaymentAdapterContext, type PaymentProviderAdapter } from "@grigora/commerce-core";
import { installUI, type UIHandle } from "../install";
import type { GCartDrawer } from "../drawer";
import type { GBuyBox } from "../buy-box";
import type { GCheckout } from "../checkout";
import type { GOrderStatus } from "../order-status";
import { resetReturn } from "../return";
import { catalogLine, fakeFetch, serverLine, validateResponse, STORE, type FakeRequest } from "../../../core/src/__tests__/helpers";
import { createCommerce } from "../../../core/src/commerce";
import { createPaddleAdapter, resetPaddle, type PaddleCheckoutEvent, type PaddleGlobal } from "../../../adapter-paddle/src/index";

const PADDLE_TXN = "txn_01habcdefghjkmnpqrstvwxyz";
const PADDLE_STORE = { ...STORE, checkout: { ...STORE.checkout, provider: "paddle", mode: "hosted", embedded_supported: false, hosted_supported: true } };

function fakePaddle() {
  let callback: ((event: PaddleCheckoutEvent) => void) | undefined;
  const paddle = {
    Environment: { set: vi.fn() },
    Initialize: vi.fn((options: { eventCallback?: (event: PaddleCheckoutEvent) => void }) => {
      callback = options.eventCallback;
    }),
    Checkout: { open: vi.fn(), close: vi.fn() },
  };
  return { paddle: paddle as unknown as PaddleGlobal & typeof paddle, emit: (name: string) => callback?.({ name }) };
}

function paddleCheckout(orderId: string, mode = "overlay") {
  return {
    provider: "paddle",
    mode: "hosted",
    paddle_display_mode: mode,
    paddle_hosted_url: "",
    checkout_id: PADDLE_TXN,
    checkout_url: `https://shop.test/checkout?order_id=${orderId}&_ptxn=${PADDLE_TXN}`,
    order_id: orderId,
    client_token: "test_token",
    environment: "sandbox",
    lookup_token: "tok_".padEnd(24, "z"),
  };
}

const TEE = {
  ...catalogLine("tee"),
  title: "Tee",
  price_amount: 1500,
  compare_at_amount: 2000,
  has_variants: true,
  options: [{ name: "Size", values: ["S", "M"] }],
  variants: [
    { variant_id: "s", title: "S", option_values: { Size: "S" }, price_amount: 1500, currency: "USD", in_stock: true, inventory: { tracked: true, available: 3 } },
    { variant_id: "m", title: "M", option_values: { Size: "M" }, price_amount: 1700, currency: "USD", in_stock: false, inventory: { tracked: true, available: 0 } },
  ],
};

const PRICES: Record<string, number> = { a: 500, b: 700, tee: 1500 };

function api(overrides: Partial<Record<string, (req: FakeRequest) => { status?: number; body?: unknown } | undefined>> = {}) {
  return (req: FakeRequest) => {
    const custom = overrides[req.path];
    if (custom) return custom(req);
    if (req.path === "/storefront/p1/settings") return { body: { store: STORE } };
    if (req.path === "/storefront/p1/catalog") return { body: { store: STORE, products: [catalogLine("a"), catalogLine("b"), TEE], collections: [] } };
    if (req.path === "/storefront/p1/products/tee") return { body: { product: TEE } };
    if (req.path === "/storefront/p1/products/a") return { body: { product: catalogLine("a") } };
    if (req.path === "/cart/validate") {
      const lines = (req.body.line_items as Array<{ product_id: string; variant_id: string; quantity: number }>).map((line) =>
        serverLine(line.product_id, PRICES[line.product_id] ?? 1000, line.quantity, { variant_id: line.variant_id || "", requires_shipping: line.product_id === "b" })
      );
      const requiresShipping = lines.some((l) => l.requires_shipping);
      const address = req.body.shipping_address as { country?: string } | undefined;
      return {
        body: validateResponse(lines, {
          requires_shipping: requiresShipping,
          shipping_amount: requiresShipping && address?.country ? 500 : 0,
          total_amount: lines.reduce((sum, l) => sum + l.unit_amount * l.quantity, 0) + (requiresShipping && address?.country ? 500 : 0),
          shipping_quote: requiresShipping
            ? address?.country
              ? { required: true, eligible: true, code: "shipping_rate_selected", rate_id: "std", rate_name: "Standard", amount: 500, country: address.country, available_rates: [{ rate_id: "std", rate_name: "Standard", amount: 500, currency: "USD" }, { rate_id: "exp", rate_name: "Express", amount: 1500, currency: "USD" }] }
              : { required: true, eligible: false, code: "shipping_address_required", message: "Enter a shipping country to see available delivery rates.", available_rates: [] }
            : { required: false, eligible: true, code: "not_required", available_rates: [] },
        }),
      };
    }
    if (req.path === "/checkout/session") {
      return { body: { checkout: { provider: "stripe", mode: "hosted", checkout_url: "https://checkout.stripe.com/s/1", order_id: "ord_h", lookup_token: "tok_".padEnd(24, "h") }, order_id: "ord_h", subtotal_amount: 500, total_amount: 500, currency: "USD" } };
    }
    if (req.path === "/checkout/embedded") {
      return { body: { checkout: { provider: "stripe", mode: "embedded", order_id: "ord_e", client_secret: "pi_secret", publishable_key: "pk_test_1", amount: 500, currency: "USD", lookup_token: "tok_".padEnd(24, "e") }, order_id: "ord_e", subtotal_amount: 500, total_amount: 500, currency: "USD" } };
    }
    if (req.path === "/checkout/embedded/confirm") return { body: { ok: true, order_id: req.body.order_id, order: { order_id: req.body.order_id, status: "paid", payment_status: "paid", total_amount: 500, currency: "USD" } } };
    if (req.path === "/checkout/cancel") return { body: { ok: true } };
    if (req.path === "/orders/lookup") {
      const id = String(req.body.order_id);
      if (id === "ord_pending") return { body: { order: { order_id: id, status: "pending", payment_status: "pending", total_amount: 500, currency: "USD" } } };
      if (id === "ord_bad") return { status: 404, body: { message: "Order not found." } };
      return { body: { order: { order_id: id, status: "paid", payment_status: "paid", total_amount: 500, currency: "USD", line_items: [{ title: "Product a", quantity: 1, unit_amount: 500 }], invoice_url: "https://inv/1" } } };
    }
    return undefined;
  };
}

const BILLING = { name: "Ada Lovelace", email: "ada@example.com", phone: "4155552671", line1: "1 Market St", city: "San Francisco", state: "CA", postalCode: "94105", country: "US" };

let commerce: GrigoraCommerce;
let handle: UIHandle | null = null;
let calls: FakeRequest[];
let navigate: ReturnType<typeof vi.fn>;

function setup(handler = api(), storage = new MemoryStorageAdapter(), uiOptions = {}) {
  const fake = fakeFetch(handler);
  calls = fake.calls;
  navigate = vi.fn();
  commerce = createCommerce({ projectId: "p1", apiBase: "https://api.test", fetch: fake.fetchImpl, storage, locale: "en-US", navigate: navigate as unknown as (url: string) => void });
  handle = installUI(commerce, { continueShoppingUrl: "/shop", ...uiOptions });
  return commerce;
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
async function settle(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) await tick(5);
}

beforeEach(() => {
  document.body.innerHTML = "";
  window.history.replaceState({}, "", "/");
});

afterEach(() => {
  resetPaddle();
  handle?.destroy();
  handle = null;
  commerce?.destroy();
  document.body.innerHTML = "";
  document.documentElement.style.overflow = "";
});

describe("installUI", () => {
  it("injects styles once, creates the drawer and exposes a handle on the instance", () => {
    setup();
    expect(document.getElementById("grigora-commerce-ui")).not.toBeNull();
    expect(document.querySelector("g-cart-drawer")).not.toBeNull();
    expect(commerce.ui).toBe(handle);
    expect(customElements.get("g-checkout")).toBeTruthy();
  });

  it("applies the store accent colour once settings load", async () => {
    setup(api({ "/storefront/p1/settings": () => ({ body: { store: { ...STORE, appearance: { accent_color: "#ff0055" } } } }) }));
    await settle();
    expect(document.getElementById("grigora-commerce-theme")?.textContent).toContain("--g-accent:#ff0055");
  });
});

describe("cart drawer", () => {
  it("opens with dialog semantics, renders lines, and closes on Escape restoring focus", async () => {
    setup();
    const opener = document.body.appendChild(document.createElement("button"));
    opener.setAttribute("data-cart-open", "");
    opener.textContent = "Cart";
    await commerce.cart.add({ productId: "a", quantity: 2, title: "A", unitAmount: 500 });
    opener.focus();
    opener.click();
    await settle();
    const drawer = document.querySelector("g-cart-drawer") as GCartDrawer;
    const panel = drawer.querySelector(".g-cart-drawer")!;
    expect(drawer.open).toBe(true);
    expect(panel.getAttribute("role")).toBe("dialog");
    expect(panel.getAttribute("aria-modal")).toBe("true");
    expect(panel.getAttribute("aria-hidden")).toBe("false");
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Close cart");
    expect(document.documentElement.style.overflow).toBe("hidden");
    expect(panel.textContent).toContain("Product a");
    expect(panel.querySelector(".g-cart-line-price")?.textContent).toContain("$10.00");
    expect(panel.querySelector(".g-row-total")?.textContent).toContain("$10.00");
    expect(panel.querySelector("[data-cart-checkout]")?.hasAttribute("disabled")).toBe(false);

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(drawer.open).toBe(false);
    expect(document.activeElement).toBe(opener);
    expect(document.documentElement.style.overflow).toBe("");
  });

  it("changes quantities and removes lines from the drawer", async () => {
    setup();
    await commerce.cart.add({ productId: "a", quantity: 1, unitAmount: 500 });
    handle!.openCart();
    await settle();
    const drawer = document.querySelector("g-cart-drawer")!;
    const inc = drawer.querySelector('[data-focus-key="inc:a::"]') as HTMLButtonElement;
    inc.focus();
    inc.click();
    await settle();
    expect(commerce.cart.findLine("a")?.quantity).toBe(2);
    expect(document.activeElement?.getAttribute("data-focus-key")).toBe("inc:a::");
    (drawer.querySelector('[data-focus-key="rm:a::"]') as HTMLButtonElement).click();
    await settle();
    expect(commerce.cart.isEmpty()).toBe(true);
    expect(drawer.textContent).toContain("Your cart is empty.");
    expect(drawer.querySelector(".g-cart-empty a")?.getAttribute("href")).toBe("/shop");
  });

  it("applies and rejects discount codes inline", async () => {
    setup(
      api({
        "/cart/validate": (req) => {
          const code = req.body.discount_code as string | undefined;
          if (code === "BAD") return { status: 400, body: { message: "This discount code is invalid." } };
          const lines = [serverLine("a", 500, 1)];
          return { body: validateResponse(lines, code ? { discount_code: code, discount_amount: 50, total_amount: 450 } : {}) };
        },
      })
    );
    await commerce.cart.add({ productId: "a", unitAmount: 500 });
    handle!.openCart();
    await settle();
    const drawer = document.querySelector("g-cart-drawer")!;
    const input = drawer.querySelector<HTMLInputElement>('[data-focus-key="discount-input"]')!;
    input.value = "bad";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await settle();
    expect(drawer.textContent).toContain("This discount code is invalid.");
    const again = drawer.querySelector<HTMLInputElement>('[data-focus-key="discount-input"]')!;
    again.value = "good";
    again.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await settle();
    expect(drawer.querySelector(".g-discount-applied")?.textContent).toContain("GOOD");
    expect(drawer.querySelector(".g-row-total")?.textContent).toContain("$4.50");
  });
});

describe("data attributes", () => {
  it("adds from a button, shows feedback, updates counters and opens the cart", async () => {
    setup();
    document.body.innerHTML = `
      <button id="add" data-grigora-add data-product-id="a" data-price="500" data-title="A">Add</button>
      <a href="/cart" data-cart-open>Cart (<span data-cart-count>0</span>)</a>
      <span data-cart-subtotal></span>`;
    const button = document.getElementById("add") as HTMLButtonElement;
    button.click();
    expect(button.textContent).toBe("Adding…");
    await settle();
    expect(button.textContent).toBe("Added");
    expect(commerce.cart.count()).toBe(1);
    expect(document.querySelector("[data-cart-count]")?.textContent).toBe("1");
    expect(document.querySelector("[data-cart-subtotal]")?.textContent).toBe("$5.00");
    expect((document.querySelector("g-cart-drawer") as GCartDrawer).open).toBe(true);
  });

  it("upgrades mount points added later and reports missing ids", async () => {
    setup();
    const holder = document.createElement("div");
    holder.setAttribute("data-grigora-buy-box", "");
    holder.setAttribute("data-product-slug", "tee");
    document.body.appendChild(holder);
    await settle();
    expect(holder.querySelector("g-buy-box")?.getAttribute("product")).toBe("tee");
    const bad = document.createElement("button");
    bad.setAttribute("data-grigora-add", "");
    document.body.appendChild(bad);
    bad.click();
    await settle();
    expect(document.querySelector(".g-toast")?.textContent).toContain("data-product-id");
  });
});

describe("buy box", () => {
  it("preselects the first variant and adds it without an option click", async () => {
    setup();
    const box = document.createElement("g-buy-box") as GBuyBox;
    box.setAttribute("product", "tee");
    box.setAttribute("buy-now", "off");
    document.body.appendChild(box);
    await settle();
    expect(box.querySelector(".g-price-now")?.textContent).toBe("$15.00");
    // The selected variant has no compare-at price, even though the product does.
    expect(box.querySelector(".g-price-was")).toBeNull();
    const chips = Array.from(box.querySelectorAll<HTMLButtonElement>(".g-chip"));
    expect(chips.map((c) => c.textContent)).toEqual(["S", "M"]);
    expect(chips[1].hasAttribute("data-unavailable")).toBe(true);
    expect(chips[0].getAttribute("aria-pressed")).toBe("true");
    expect(chips[1].getAttribute("aria-pressed")).toBe("false");
    expect(box.selectedVariant()?.id).toBe("s");
    const add = box.querySelector<HTMLButtonElement>("[data-buybox-add]")!;
    expect(add.disabled).toBe(false);
    expect(box.querySelector(".g-stock")?.textContent).toBe("Only 3 left");
    add.click();
    await settle();
    expect(commerce.cart.findLine("tee", "s")?.quantity).toBe(1);
    expect(box.textContent).toContain("1 in cart");
  });

  it.each(["", "unknown-variant"])("falls back to the first variant for variant=%j", async (variant) => {
    setup();
    const box = document.createElement("g-buy-box") as GBuyBox;
    box.setAttribute("product", "tee");
    box.setAttribute("variant", variant);
    document.body.appendChild(box);
    await settle();
    expect(box.selectedVariant()?.id).toBe("s");
    expect(box.querySelector<HTMLButtonElement>("[data-buybox-add]")?.disabled).toBe(false);
    expect(box.querySelector<HTMLButtonElement>("[data-buybox-buy]")?.disabled).toBe(false);
  });

  it("preserves an explicit variant and blocks purchases when it is sold out", async () => {
    setup();
    const box = document.createElement("g-buy-box") as GBuyBox;
    box.setAttribute("product", "tee");
    box.setAttribute("variant", "m");
    document.body.appendChild(box);
    await settle();
    expect(box.selectedVariant()?.id).toBe("m");
    expect(box.querySelector(".g-price-now")?.textContent).toBe("$17.00");
    expect(box.querySelector(".g-stock")?.textContent).toBe("Sold out");
    expect(box.querySelector<HTMLButtonElement>("[data-buybox-add]")?.disabled).toBe(true);
    expect(box.querySelector<HTMLButtonElement>("[data-buybox-buy]")?.disabled).toBe(true);
    box.querySelector<HTMLButtonElement>(".g-chip")!.click();
    expect(box.selectedVariant()?.id).toBe("s");
    expect(box.querySelector<HTMLButtonElement>("[data-buybox-add]")?.disabled).toBe(false);
  });

  it("selects all options of the first variant and keeps a sold-out first variant disabled", async () => {
    const product = {
      ...TEE,
      options: [{ name: "Size", values: ["M", "S"] }, { name: "Color", values: ["Blue", "Red"] }],
      variants: [
        { ...TEE.variants[1], option_values: { Size: "M", Color: "Blue" } },
        { ...TEE.variants[0], option_values: { Size: "S", Color: "Red" } },
      ],
    };
    setup(api({ "/storefront/p1/products/tee": () => ({ body: { product } }) }));
    const box = document.createElement("g-buy-box") as GBuyBox;
    box.setAttribute("product", "tee");
    document.body.appendChild(box);
    await settle();
    expect(box.selectedVariant()?.id).toBe("m");
    expect(Array.from(box.querySelectorAll('.g-chip[aria-pressed="true"]')).map((chip) => chip.textContent)).toEqual(["M", "Blue"]);
    expect(box.querySelector<HTMLButtonElement>("[data-buybox-add]")?.disabled).toBe(true);
    expect(box.querySelector<HTMLButtonElement>("[data-buybox-buy]")?.disabled).toBe(true);
  });

  it("keeps products with no available variants disabled", async () => {
    setup(api({ "/storefront/p1/products/tee": () => ({ body: { product: { ...TEE, variants: [] } } }) }));
    const box = document.createElement("g-buy-box") as GBuyBox;
    box.setAttribute("product", "tee");
    document.body.appendChild(box);
    await settle();
    expect(box.selectedVariant()).toBeNull();
    expect(box.querySelector<HTMLButtonElement>("[data-buybox-add]")?.disabled).toBe(true);
  });

  it("buy now adds and opens the checkout dialog", async () => {
    setup();
    const box = document.createElement("g-buy-box") as GBuyBox;
    box.setAttribute("product", "a");
    document.body.appendChild(box);
    await settle();
    box.querySelector<HTMLButtonElement>("[data-buybox-buy]")!.click();
    await settle();
    expect(commerce.cart.findLine("a")).not.toBeNull();
    expect(document.querySelector(".g-dialog-root g-checkout")).not.toBeNull();
  });
});

function fill(root: Element, scope: "billing" | "shipping", values: Record<string, string>) {
  for (const [key, value] of Object.entries(values)) {
    const control = root.querySelector<HTMLInputElement | HTMLSelectElement>(`[name="${scope}.${key}"]`)!;
    control.value = value;
    control.dispatchEvent(new Event("input", { bubbles: true }));
    control.dispatchEvent(new Event("change", { bubbles: true }));
  }
}

describe("checkout", () => {
  it.each([["cashfree", "Cashfree"], ["payu", "PayU India"], ["square", "Square"]])("redirects to %s without an embedded adapter or client credentials", async (provider, label) => {
    const checkoutUrl = "https://checkout.example/" + provider;
    const store = { ...STORE, checkout: { provider, mode: "hosted", embedded_supported: false, hosted_supported: true } };
    setup(api({
      "/storefront/p1/settings": () => ({ body: { store } }),
      "/checkout/session": () => ({ body: {
        checkout: { provider, mode: "hosted", checkout_url: checkoutUrl, checkout_id: "square-order", order_id: "ord_s" },
        order_id: "ord_s", total_amount: 500, currency: "USD",
      } }),
    }));
    await commerce.cart.add({ productId: "a", unitAmount: 500 });
    const checkout = document.createElement("g-checkout") as GCheckout;
    document.body.appendChild(checkout);
    await settle(10);
    fill(checkout, "billing", BILLING);
    await settle(30);
    const button = checkout.querySelector<HTMLButtonElement>("[data-pay]")!;
    expect(button.textContent).toContain("Continue to " + label);
    button.click();
    await settle(10);
    expect(navigate).toHaveBeenCalledWith(checkoutUrl);
    expect(calls.some(c => c.path.includes("/embedded"))).toBe(false);
  });

  it("validates the address, quotes shipping and redirects for a hosted store", async () => {
    setup(api({ "/storefront/p1/settings": () => ({ body: { store: { ...STORE, checkout: { ...STORE.checkout, mode: "hosted", embedded_supported: false } } } }) }));
    await commerce.cart.add({ productId: "b", unitAmount: 700 });
    const checkout = document.createElement("g-checkout") as GCheckout;
    document.body.appendChild(checkout);
    await settle(10);
    const pay = checkout.querySelector<HTMLButtonElement>("[data-pay]")!;
    expect(pay.textContent).toContain("Continue to Stripe");
    expect(checkout.querySelector(".g-summary-title")?.textContent).toBe("Product b");
    pay.click();
    await settle();
    expect(checkout.querySelector(".g-alert")?.textContent).toContain("Contact");
    expect(checkout.querySelector('[name="billing.email"]')?.getAttribute("aria-invalid")).toBe("true");
    expect(calls.filter((c) => c.path === "/checkout/session")).toHaveLength(0);

    fill(checkout, "billing", BILLING);
    await settle(30);
    const rates = checkout.querySelectorAll<HTMLInputElement>('input[name="g-shipping-rate"]');
    expect(rates).toHaveLength(2);
    expect(checkout.querySelector(".g-checkout-summary")?.textContent).toContain("$5.00");
    rates[1].click();
    rates[1].dispatchEvent(new Event("change", { bubbles: true }));
    await settle(30);
    const lastQuote = calls.filter((c) => c.path === "/cart/validate").pop()!;
    expect(lastQuote.body.shipping_rate_id).toBe("exp");
    expect(lastQuote.body.billing_address).toMatchObject({ country: "US", postal_code: "94105" });

    checkout.querySelector<HTMLButtonElement>("[data-pay]")!.click();
    await settle(10);
    const session = calls.find((c) => c.path === "/checkout/session")!;
    expect(session.headers["idempotency-key"]).toBeTruthy();
    expect(session.body).toMatchObject({ shipping_rate_id: "exp", customer_email: "ada@example.com" });
    expect(navigate).toHaveBeenCalledWith("https://checkout.stripe.com/s/1");
  });

  it("uses contact details for a separate shipping address, including after toggling and reloading", async () => {
    setup(api({ "/storefront/p1/settings": () => ({ body: { store: { ...STORE, checkout: { ...STORE.checkout, mode: "hosted", embedded_supported: false } } } }) }));
    await commerce.cart.add({ productId: "b", unitAmount: 700 });
    let checkout = document.createElement("g-checkout") as GCheckout;
    document.body.appendChild(checkout);
    await settle(10);
    fill(checkout, "billing", BILLING);
    const same = checkout.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    same.click();
    expect(same.checked).toBe(false);
    const shipping = { line1: "20 Shipping Road", line2: "Suite 2", city: "New York", state: "NY", postalCode: "10001", country: "US" };
    fill(checkout, "shipping", shipping);
    same.click();
    same.click();
    await settle(30);
    // Restore the independently entered address, and read contact edits fresh.
    checkout.remove();
    checkout = document.createElement("g-checkout") as GCheckout;
    document.body.appendChild(checkout);
    await settle(10);
    expect(checkout.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(false);
    fill(checkout, "billing", { email: "updated@example.com", name: "Updated Shopper", phone: "2125552671" });
    await settle(30);
    checkout.querySelector<HTMLButtonElement>("[data-pay]")!.click();
    await settle(10);
    const session = calls.find(c => c.path === "/checkout/session");
    expect(session, checkout.querySelector(".g-alert")?.textContent || "").toBeDefined();
    const contact = { email: "updated@example.com", name: "Updated Shopper", phone: "2125552671" };
    expect(session!.body.shipping_address).toMatchObject({ ...contact, line1: shipping.line1, line2: shipping.line2, city: shipping.city, postal_code: shipping.postalCode });
    expect(session!.body.billing_address).toMatchObject({ ...contact, line1: BILLING.line1, postal_code: BILLING.postalCode });
    const quote = calls.filter(c => c.path === "/cart/validate").pop()!;
    expect(quote.body.shipping_address).toMatchObject({ ...contact, line1: shipping.line1 });
    expect(navigate).toHaveBeenCalledWith("https://checkout.stripe.com/s/1");
  });

  it("reports an invalid separate shipping field and focuses a field the shopper can edit", async () => {
    setup();
    await commerce.cart.add({ productId: "b", unitAmount: 700 });
    const checkout = document.createElement("g-checkout") as GCheckout;
    document.body.appendChild(checkout);
    await settle(10);
    fill(checkout, "billing", BILLING);
    checkout.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
    fill(checkout, "shipping", { line1: "20 Shipping Road", city: "New York", state: "NY", country: "US", postalCode: "1" });
    await settle(30);
    checkout.querySelector<HTMLButtonElement>("[data-pay]")!.click();
    await settle();
    expect(checkout.querySelector(".g-alert")?.textContent).toContain("Shipping address: Enter a valid postal code");
    expect(document.activeElement).toBe(checkout.querySelector('[name="shipping.postalCode"]'));
    expect(calls.filter(c => c.path.startsWith("/checkout/"))).toHaveLength(0);
  });

  it("mounts an embedded adapter, pays, confirms and lands on the success page", async () => {
    setup();
    const mounted = vi.fn(async (ctx: PaymentAdapterContext) => {
      ctx.container!.appendChild(document.createElement("iframe"));
      ctx.onReady?.();
    });
    const fakeStripe: PaymentProviderAdapter = {
      id: "stripe",
      supportsEmbedded: true,
      mount: mounted,
      submit: async (ctx) => ctx.onComplete({ payment_intent_id: "pi_done" }),
      destroy: vi.fn(),
    };
    commerce.providers.register(fakeStripe);
    await commerce.cart.add({ productId: "a", unitAmount: 500 });
    const checkout = document.createElement("g-checkout") as GCheckout;
    document.body.appendChild(checkout);
    await settle(10);
    fill(checkout, "billing", BILLING);
    await settle(30);
    const pay = checkout.querySelector<HTMLButtonElement>("[data-pay]")!;
    expect(pay.textContent).toContain("Continue to payment");
    pay.click();
    await settle(10);
    expect(mounted).toHaveBeenCalledTimes(1);
    expect(checkout.querySelector("[data-payment-mount] iframe")).not.toBeNull();
    expect(checkout.querySelector("[data-pay]")?.textContent).toContain("Pay $5.00");
    expect(checkout.querySelector(".g-step[data-active]")?.textContent).toContain("Payment");

    checkout.querySelector<HTMLButtonElement>("[data-pay]")!.click();
    await settle(10);
    const confirm = calls.find((c) => c.path === "/checkout/embedded/confirm")!;
    expect(confirm.body).toMatchObject({ provider: "stripe", order_id: "ord_e", payment_intent_id: "pi_done" });
    expect(navigate).toHaveBeenCalledTimes(1);
    const target = new URL(navigate.mock.calls[0][0] as string);
    expect(target.searchParams.get("order_id")).toBe("ord_e");
    expect(target.searchParams.get("lookup_token")).toBe("tok_".padEnd(24, "e"));
  });

  it("cancels a prepared payment when the shopper edits the order", async () => {
    setup();
    commerce.providers.register({ id: "stripe", supportsEmbedded: true, mount: async () => {}, submit: async () => {}, destroy: () => {} });
    await commerce.cart.add({ productId: "a", unitAmount: 500 });
    const checkout = document.createElement("g-checkout") as GCheckout;
    document.body.appendChild(checkout);
    await settle(10);
    fill(checkout, "billing", BILLING);
    await settle(30);
    checkout.querySelector<HTMLButtonElement>("[data-pay]")!.click();
    await settle(10);
    expect(commerce.checkout.current()?.orderId).toBe("ord_e");
    fill(checkout, "billing", { line1: "2 Other St" });
    await settle(10);
    const cancel = calls.find((c) => c.path === "/checkout/cancel")!;
    expect(cancel.body).toMatchObject({ order_id: "ord_e", token: "tok_".padEnd(24, "e") });
    expect(checkout.querySelector("[data-pay]")?.textContent).toContain("Continue to payment");
    expect(checkout.querySelector(".g-alert")?.textContent).toContain("Your order changed");
  });

  it("falls back to hosted when the embedded adapter cannot load", async () => {
    setup();
    commerce.providers.register({
      id: "stripe",
      supportsEmbedded: true,
      loadScript: async () => {
        throw new Error("blocked");
      },
      mount: async () => {},
      submit: async () => {},
      destroy: () => {},
    });
    await commerce.cart.add({ productId: "a", unitAmount: 500 });
    const checkout = document.createElement("g-checkout") as GCheckout;
    document.body.appendChild(checkout);
    await settle(10);
    fill(checkout, "billing", BILLING);
    await settle(30);
    checkout.querySelector<HTMLButtonElement>("[data-pay]")!.click();
    await settle(10);
    expect(calls.some((c) => c.path === "/checkout/embedded")).toBe(true);
    expect(calls.some((c) => c.path === "/checkout/cancel")).toBe(true);
    expect(calls.some((c) => c.path === "/checkout/session")).toBe(true);
    expect(navigate).toHaveBeenCalledWith("https://checkout.stripe.com/s/1");
  });

  it("opens Paddle on the page for a hosted Paddle session and waits for the webhook instead of confirming", async () => {
    setup(
      api({
        "/storefront/p1/settings": () => ({ body: { store: PADDLE_STORE } }),
        "/checkout/session": () => ({ body: { checkout: paddleCheckout("ord_pd"), order_id: "ord_pd", subtotal_amount: 500, total_amount: 500, currency: "USD" } }),
      })
    );
    const { paddle, emit } = fakePaddle();
    commerce.providers.register(createPaddleAdapter({ loader: async () => paddle }));
    const completed = vi.fn();
    commerce.on("checkout:completed", completed);
    await commerce.cart.add({ productId: "a", unitAmount: 500 });
    const checkout = document.createElement("g-checkout") as GCheckout;
    document.body.appendChild(checkout);
    await settle(10);
    fill(checkout, "billing", BILLING);
    await settle(30);
    const pay = checkout.querySelector<HTMLButtonElement>("[data-pay]")!;
    expect(pay.textContent).toContain("Continue to Paddle");
    pay.click();
    await settle(10);
    expect(navigate).not.toHaveBeenCalled();
    expect(checkout.querySelector("[data-pay]")?.textContent).toContain("Pay $5.00");
    checkout.querySelector<HTMLButtonElement>("[data-pay]")!.click();
    await settle(10);
    expect(paddle.Checkout.open).toHaveBeenCalledWith(expect.objectContaining({ transactionId: PADDLE_TXN, customer: expect.objectContaining({ email: "ada@example.com" }) }));
    emit("checkout.completed");
    await settle(10);
    expect(calls.some((c) => c.path === "/checkout/embedded/confirm")).toBe(false);
    expect(completed).toHaveBeenCalledWith({ orderId: "ord_pd", lookupToken: "tok_".padEnd(24, "z"), order: null });
    expect(navigate).toHaveBeenCalledTimes(1);
    const target = new URL(navigate.mock.calls[0][0] as string);
    expect(target.searchParams.get("order_id")).toBe("ord_pd");
  });

  it("follows the Paddle order page when Paddle.js cannot load, without a second order", async () => {
    setup(
      api({
        "/storefront/p1/settings": () => ({ body: { store: PADDLE_STORE } }),
        "/checkout/session": () => ({ body: { checkout: paddleCheckout("ord_pd"), order_id: "ord_pd", subtotal_amount: 500, total_amount: 500, currency: "USD" } }),
      })
    );
    commerce.providers.register(
      createPaddleAdapter({
        loader: async () => {
          throw new Error("blocked");
        },
      })
    );
    await commerce.cart.add({ productId: "a", unitAmount: 500 });
    const checkout = document.createElement("g-checkout") as GCheckout;
    document.body.appendChild(checkout);
    await settle(10);
    fill(checkout, "billing", BILLING);
    await settle(30);
    checkout.querySelector<HTMLButtonElement>("[data-pay]")!.click();
    await settle(10);
    expect(calls.filter((c) => c.path === "/checkout/session")).toHaveLength(1);
    expect(calls.some((c) => c.path === "/checkout/cancel")).toBe(false);
    expect(navigate).toHaveBeenCalledWith(paddleCheckout("ord_pd").checkout_url);
  });

  it("shows the order status instead of the form when returning from payment", async () => {
    window.history.replaceState({}, "", `/checkout?order_id=ord_1&lookup_token=${"tok_".padEnd(24, "r")}`);
    setup();
    resetReturn(commerce);
    const checkout = document.createElement("g-checkout") as GCheckout;
    document.body.appendChild(checkout);
    await settle(10);
    const status = checkout.querySelector("g-order-status");
    expect(status).not.toBeNull();
    expect(status?.getAttribute("data-state")).toBe("paid");
  });
});

describe("order status", () => {
  it.each([
    ["sent", "Your invoice has been sent to your email."],
    ["pending", "You'll receive your invoice by email."],
    ["failed", "Your invoice email is delayed."],
  ])("shows %s email delivery for AI orders without a storefront invoice link", async (emailStatus, message) => {
    setup(api({ "/orders/lookup": () => ({ body: { order: {
      order_id: "ord_ai", status: "paid", payment_status: "paid",
      invoice_url: "https://store.test/invoice/old-route",
      invoice_delivery_method: "email", invoice_email_status: emailStatus,
    } } }) }));
    const status = document.createElement("g-order-status") as GOrderStatus;
    status.setAttribute("order-id", "ord_ai");
    status.setAttribute("lookup-token", "tok_".padEnd(24, "p"));
    document.body.appendChild(status);
    await settle(10);
    expect(status.getAttribute("data-state")).toBe("paid");
    expect(status.textContent).toContain(message);
    expect(status.textContent).not.toContain("View invoice");
    expect(status.querySelector('a[href*="/invoice/"]')).toBeNull();
  });

  it("verifies a paid order, clears the cart and shows the summary", async () => {
    setup();
    await commerce.cart.add({ productId: "a", unitAmount: 500 });
    const paid = vi.fn();
    commerce.on("order:paid", paid);
    const status = document.createElement("g-order-status") as GOrderStatus;
    status.setAttribute("order-id", "ord_1");
    status.setAttribute("lookup-token", "tok_".padEnd(24, "p"));
    document.body.appendChild(status);
    await settle(10);
    expect(status.getAttribute("data-state")).toBe("paid");
    expect(status.textContent).toContain("ORD_1");
    expect(status.textContent).toContain("1 × Product a");
    expect(status.querySelector('a[href="https://inv/1"]')).not.toBeNull();
    expect(commerce.cart.isEmpty()).toBe(true);
    expect(paid).toHaveBeenCalledTimes(1);
  });

  it("keeps the cart while pending and offers to check again; reports a bad link", async () => {
    setup();
    await commerce.cart.add({ productId: "a", unitAmount: 500 });
    const status = document.createElement("g-order-status") as GOrderStatus;
    status.setAttribute("order-id", "ord_pending");
    status.setAttribute("lookup-token", "tok_".padEnd(24, "p"));
    status.setAttribute("poll", "off");
    document.body.appendChild(status);
    await settle(10);
    expect(status.getAttribute("data-state")).toBe("pending");
    expect(status.textContent).toContain("Check again");
    expect(commerce.cart.isEmpty()).toBe(false);

    const bad = document.createElement("g-order-status") as GOrderStatus;
    bad.setAttribute("order-id", "ord_bad");
    bad.setAttribute("lookup-token", "tok_".padEnd(24, "b"));
    document.body.appendChild(bad);
    await settle(10);
    expect(bad.getAttribute("data-state")).toBe("error");
  });

  it("offers and opens Paddle for an unpaid order the shopper was sent to pay, then confirms it", async () => {
    const storage = new MemoryStorageAdapter();
    storage.set("grigora-commerce-checkout-p1", JSON.stringify({ orderId: "ord_pp", lookupToken: "tok_".padEnd(24, "z"), provider: "paddle", clientData: paddleCheckout("ord_pp"), awaitingReturn: false, at: Date.now() }));
    window.history.replaceState({}, "", `/checkout?order_id=ord_pp&lookup_token=${"tok_".padEnd(24, "z")}&_ptxn=${PADDLE_TXN}`);
    let paid = false;
    setup(
      api({ "/orders/lookup": (req) => ({ body: { order: { order_id: req.body.order_id, status: paid ? "paid" : "pending", payment_status: paid ? "paid" : "pending", total_amount: 500, currency: "USD" } } }) }),
      storage
    );
    const { paddle, emit } = fakePaddle();
    commerce.providers.register(createPaddleAdapter({ loader: async () => paddle }));
    resetReturn(commerce);
    const status = document.createElement("g-order-status") as GOrderStatus;
    document.body.appendChild(status);
    await settle(10);
    expect(status.getAttribute("data-state")).toBe("payment");
    expect(status.textContent).toContain("Pay with Paddle");
    // Opened once on arrival; Paddle.js never sees `_ptxn`.
    expect(paddle.Checkout.open).toHaveBeenCalledTimes(1);
    expect(new URL(window.location.href).searchParams.get("_ptxn")).toBeNull();
    paid = true;
    emit("checkout.completed");
    await settle(10);
    expect(status.getAttribute("data-state")).toBe("paid");
    expect(commerce.checkout.remembered()).toBeNull();
  });

  it("does not offer payment for a Paddle order this browser did not start", async () => {
    window.history.replaceState({}, "", `/checkout?order_id=ord_pending&lookup_token=${"tok_".padEnd(24, "z")}&_ptxn=${PADDLE_TXN}`);
    setup();
    const { paddle } = fakePaddle();
    commerce.providers.register(createPaddleAdapter({ loader: async () => paddle }));
    resetReturn(commerce);
    const status = document.createElement("g-order-status") as GOrderStatus;
    status.setAttribute("poll", "off");
    document.body.appendChild(status);
    await settle(10);
    expect(status.getAttribute("data-state")).toBe("pending");
    expect(paddle.Checkout.open).not.toHaveBeenCalled();
  });

  it("opens a status dialog on any page that carries return parameters", async () => {
    window.history.replaceState({}, "", `/shop?order_id=ord_1&lookup_token=${"tok_".padEnd(24, "d")}`);
    setup();
    await settle(10);
    expect(document.querySelector(".g-dialog-root g-order-status")?.getAttribute("data-state")).toBe("paid");
  });
});

describe("elements that exist before the SDK loads", () => {
  it("render once installUI runs, instead of keeping their placeholder", async () => {
    // The real page: <g-checkout> and <g-buy-box> are parsed (and, the tag
    // being already defined from earlier tests, upgraded) before installUI.
    document.body.innerHTML = `
      <g-checkout><p id="placeholder">Loading checkout…</p></g-checkout>
      <g-buy-box product="a"><p>Loading…</p></g-buy-box>
      <g-cart-badge show-zero></g-cart-badge>`;
    const checkout = document.querySelector("g-checkout") as GCheckout;
    expect(checkout.querySelector("#placeholder")).not.toBeNull();
    setup();
    await settle(10);
    expect(checkout.querySelector("#placeholder")).toBeNull();
    expect(checkout.querySelector("[data-pay]")).not.toBeNull();
    expect(document.querySelector("g-buy-box [data-buybox-add]")).not.toBeNull();
    expect(document.querySelector("g-cart-badge")?.textContent).toBe("0");
  });
});

describe("theming precedence", () => {
  it("declares theme variables at zero specificity so the site's :root always wins", async () => {
    const { themeCss, BASE_CSS } = await import("../styles");
    expect(themeCss({ accent: "#ff0000" })).toMatch(/^:where\(:root\)\{/);
    // Every component rule is lowered to :where([data-g-ui]); no bare [data-g-ui] remains.
    expect(BASE_CSS.match(/(?<!\()\[data-g-ui\]/g)).toBeNull();
    expect(BASE_CSS).toContain(":where([data-g-ui]) .g-btn-primary{background:var(--g-accent)");
  });

  it("paints the payment form with the CSS variable, not the store default", async () => {
    const { resolveAccent } = await import("../checkout");
    const el = document.createElement("div");
    const spy = vi.spyOn(window, "getComputedStyle").mockReturnValue({ getPropertyValue: () => "  #7b4a2f " } as unknown as CSSStyleDeclaration);
    expect(resolveAccent(el, "#4f46e5")).toBe("#7b4a2f");
    spy.mockReturnValue({ getPropertyValue: () => "" } as unknown as CSSStyleDeclaration);
    expect(resolveAccent(el, "#4f46e5")).toBe("#4f46e5");
    expect(resolveAccent(el, "")).toBe("#111827");
    spy.mockRestore();
  });
});

describe("checkout on a phone", () => {
  it("starts with the order summary folded to one line and toggles it", async () => {
    (window as unknown as { matchMedia: unknown }).matchMedia = (query: string) => ({ matches: /max-width: 860px/.test(query), media: query, addEventListener() {}, removeEventListener() {} });
    try {
      setup();
      await commerce.cart.add({ productId: "a", unitAmount: 500 });
      const checkout = document.createElement("g-checkout") as GCheckout;
      document.body.appendChild(checkout);
      await settle(10);
      const summary = checkout.querySelector(".g-checkout-summary")!;
      const toggle = checkout.querySelector<HTMLButtonElement>(".g-summary-toggle")!;
      expect(summary.hasAttribute("data-collapsed")).toBe(true);
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(toggle.textContent).toContain("$5.00");
      expect(toggle.getAttribute("aria-controls")).toBe(checkout.querySelector(".g-summary-body")!.id);
      toggle.click();
      expect(summary.hasAttribute("data-collapsed")).toBe(false);
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      expect(checkout.querySelector(".g-pay-bar [data-pay]")).not.toBeNull();
    } finally {
      delete (window as unknown as { matchMedia?: unknown }).matchMedia;
    }
  });
});
