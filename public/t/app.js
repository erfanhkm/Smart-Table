'use strict';
// ---------------------------------------------------------------------------
// Smart Table — guest app. API contract (backend v0.2):
//   GET  /api/t/:token                      -> { table:{id,name,state}, check:null|{square_order_id,total_cents,currency,remaining_cents,items[],tenders[]} }
//   POST /api/checks/:squareOrderId/pay     <- { mode, amount_cents, tip_cents, card_nonce, idempotency_key }
//                                           -> { paymentId, remainingCents, checkState, currency, replayed }
//   errors: { error:<message>, code?:<machine code> }   (read `code`, never match on `error`)
// ---------------------------------------------------------------------------

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function uuid() {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
    const b = crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
    const h = Array.from(b, (x) => x.toString(16).padStart(2, '0'));
    return `${h.slice(0, 4).join('')}-${h.slice(4, 6).join('')}-${h.slice(6, 8).join('')}-${h.slice(8, 10).join('')}-${h.slice(10).join('')}`;
}

function formatMoney(cents, currency) {
    let out;
    try { out = new Intl.NumberFormat(LOCALES[lang] || 'en-CA', { style: 'currency', currency: currency || 'CAD' }).format(cents / 100); }
    catch { out = (cents / 100).toFixed(2) + ' ' + esc(currency || ''); }
    // F8-11: in RTL copy an un-isolated amount can swap places with the
    // surrounding punctuation/plus signs. Unicode isolates (LRI…PDI) pin
    // the amount's internal order wherever it is interpolated as text.
    return lang === 'fa' ? '⁦' + out + '⁩' : out;
}

// F8-5: guests type with their own keyboard — Persian, Arabic-Indic,
// Devanagari and Gurmukhi digits are NOT ASCII, so \D-stripping and
// parseFloat both destroyed them (phone "invalid", custom amount 0).
// Normalize digits + the Arabic/Persian decimal (٫) and thousands (٬)
// separators to ASCII before any parsing.
function normalizeDigits(s) {
    return String(s ?? '').replace(/[٠-٩۰-۹०-९੦-੯٫٬،]/g, (ch) => {
        const c = ch.codePointAt(0);
        if (ch === '٫') return '.';
        if (ch === '٬') return '';
        // C3-8 (M4): the Arabic comma is a separator, not a digit — map it
        // to ',' so the decimal-comma rule in the custom-amount handler
        // can see it.
        if (ch === '،') return ',';
        if (c >= 0x660 && c <= 0x669) return String(c - 0x660);
        if (c >= 0x6f0 && c <= 0x6f9) return String(c - 0x6f0);
        if (c >= 0x966 && c <= 0x96f) return String(c - 0x966);
        return String(c - 0xa66);
    });
}

function getTableToken() {
    const parts = location.pathname.split('/').filter(Boolean);
    const i = parts.indexOf('t');
    if (i === -1 || !parts[i + 1]) return null;
    try { return decodeURIComponent(parts[i + 1]); } catch { return null; }
}
const tableToken = getTableToken();

// ---- i18n (guest page): auto-detect from the phone language + manual switcher.
// Menu item names come from the restaurant's POS and are never translated; all
// Smart Table chrome (bill, split, tip, pay, review, loyalty) is.
const I18N = {
en: { tableWord: "Table", secureNote: "🔒 Secure payment · No app needed · No account needed", orPayWithCard: "or pay with card", payWord: "Pay", payBtn: "Pay {amt}", processing: "Processing payment...", retryPayment: "Retry payment · {amt}", askServer: "Ask your server", askServer2: "Please ask your server.", loadingBill: "Loading your bill...", connecting: "Connecting securely to the restaurant.", invalidLink: "Invalid link", invalidLinkBody: "Please scan the QR code on your table again.", couldNotLoad: "Could not load your bill", couldNotLoadBody: "Retrying… If this continues, please ask your server.", billSoon: "Your bill will appear here soon", billSoonBody: "Your bill will appear here as soon as your order is fired by your server.", posUnavailable: "Bill temporarily unavailable", posUnavailableBody: "We couldn't reach the restaurant's system just now. Please ask your server — you can still pay at the counter.", hungry: "Hungry?", hungryBody: "Browse the menu and order from your table.", viewMenu: "🍽️ View Menu", menuTab: "🍽️ Menu", billTab: "💳 Pay Your Bill", menuLoading: "Loading menu...", waitMoment: "Please wait a moment.", noMenu: "No menu available", menuTitle: "Menu", menuSub: "Tap + to add items, then send your order directly to the kitchen.", itemsInCart: "{n} items in cart", itemsInCart_1: "1 item in cart", sending: "Sending...", sendOrder: "Send Order →", orderSent: "Order sent to the kitchen ✓", orderDup: "Order already placed ✓", orderAskServer: "Your earlier order may already be with the kitchen — please ask your server before ordering again.", orderPartSent: "Some of your items were already with the kitchen — the rest of your order has been sent ✓", orderRestBlocked: "Part of your order is with the kitchen, but the rest could not be sent. Please ask your server.", orderRestUnknown: "Part of your order is with the kitchen, and the rest may have been sent too — please ask your server before ordering again.", orderClearBatch: "Server confirmed — clear & continue", splitPayment: "Split Payment", splitFull: "Full", splitEqual: "Equal", splitCustom: "Custom", splitItems: "Group Pay", addTip: "Add Tip", tipNone: "None", itemizedBill: "Itemized Bill", alreadyPaid: "ALREADY PAID", paymentWord: "Payment", cardWord: "Card", totalBill: "Total Bill", remainingDue: "Remaining Due", fullBody: "Paying the full remaining balance of {amt}.", splitAmong: "Split among {n} people", yourShare: "Your share:", customAmount: "Custom Amount", myItemsHelp: "Tap the items you had — your claim shows on everyone's phone, so nothing gets paid twice. Everyone pays for their own claimed items.", unconfirmedTitle: "Unconfirmed payment", attentionTitle: "Payment needs attention", blockedBody: "Your server can confirm this payment. You can also tap “Retry payment” — it re-checks exactly this payment and cannot charge you twice.", unconfirmedBody: "Your last attempt ({amt} + {tip} tip) was not confirmed. Retrying re-sends exactly that payment and cannot charge you twice.", paySuccess: "Payment Successful!", thanksDining: "Thank you for dining with us. Your payment has been processed.", billSettled: "Bill Settled ✓", billSettledBody: "Thank you for dining with us.", receiptSummary: "Receipt Summary", totalSettled: "Total Settled", printReceipt: "🖨️ Print Receipt", emailReceipt: "✉️ Email Receipt", sendReceipt: "Send Receipt", receiptOptions: "Receipt", printAndEmail: "🖨️✉️ Print + Email", noReceipt: "No receipt, thanks", receiptPrinting: "Sending to the printer…", receiptPrintedOk: "Your receipt is printing at your table ✓", receiptPrintUnavailable: "Printing isn't available at this table right now — your server can print it for you.", receiptAlreadyPrinted: "Your receipt was already sent to this table's printer.", receiptPrintFailed: "Could not reach the printer. Please ask your server.", noReceiptOk: "No receipt — you're all set ✓", howWasIt: "How was it?", thanksExcl: "Thanks! 🎉", gladLoved: "Glad you loved it.", googleReviewHelp: "A quick Google review helps other guests find us — it only takes a moment.", leaveGoogleReview: "⭐ Leave a Google Review", thanksFeedback: "Thanks for the feedback", wellWork: "We'll work on it.", commentPlaceholder: "What could be better? (optional)", sendFeedback: "Send Feedback", loyaltyTitle: "Loyalty", rewardUnlocked: "🎉 Reward Unlocked!", showServer: "Show this screen to your server.", moreVisits: "{n} more visits for {reward}", moreVisits_1: "1 more visit for {reward}", joinLoyalty: "Join Loyalty 🎁", loyaltyHelp: "Earn rewards — just your phone number, no account.", phonePlaceholder: "Phone number", countMyVisit: "Count My Visit", joining: "Joining...", validPhone: "Please enter a valid phone number.", validEmail: "Please enter a valid email address.", validAmount: "Please select a valid amount to pay.", paymentReceived: "Payment received ✓ Remaining balance: {amt}", receiptSentTo: "Receipt sent to {email} ✓", declined: "Card declined or could not be charged — you were not charged. Please try another card.", attemptFailed: "That attempt did not go through and you were not charged. Please try again or use another card.", unconfirmed: "We could not confirm whether your payment went through. Tap “Retry payment” — it is safe: the same request is re-sent and you will not be charged twice.", askStaff: "We could not confirm your payment. Please ask your server — do NOT pay again.", billChanged: "Your bill changed since your last payment attempt. If that payment went through you will see it under “Already paid”. Please review the balance before paying again.", cardNumber: "Card number", checkCardDetails: "Please check your card details.", loadMenuFailed: "Could not load the menu. Please try again.", joinFailed: "Could not join. Please try again.", ratingFailed: "Your feedback could not be sent. Please try again.", tapAgain: "The total changed — please tap again to review it.", cancelWord: "Cancel", taken: "Taken", claimedProgress: "{n} of {total} items claimed", paidSoFar: "Paid so far: {amt} of {total}", justClaimed: "Someone at your table just claimed that item.", claimFailed: "Could not update your selection. Please try again.", shareTipTotal: "Share {share} · Tip {tip} · Total {total}", cappedNotice: "That is more than the remaining balance — the amount was capped at {amt}.", splitRest: "Split the remaining balance among {n} people", yourShareOfCheck: "Your share of the check", tipWord: "Tip", cardUnavailable: "Card payments are not available at this location.", orderFailed: "Order could not be placed. Please try again.", payProcessFailed: "Payment could not be processed.", cardEntryFailed: "Card entry failed — please try again.", receiptSendFailed: "Could not send receipt. Please try again.", paymentCancelled: "Payment cancelled.", walletUnavailable: "That payment option is not available on this device.", walletIncomplete: "Payment was not completed.", libraryFailed: "Could not load the payment library. Please try again.", tokenizeFailed: "Card could not be tokenized. Please try again.", formStartFailed: "Could not start the payment form.", cardProcessFailed: "Card could not be processed.", billLabel: "Bill {n}", payTimedOut: "Payment timed out — please try again. If a payment went through you will see it under “Already paid”." },
fa: { tableWord: "میز", secureNote: "🔒 پرداخت امن · بدون نیاز به اپ · بدون نیاز به حساب", orPayWithCard: "یا با کارت پرداخت کنید", payWord: "پرداخت", payBtn: "پرداخت {amt}", processing: "در حال پردازش پرداخت...", retryPayment: "تلاش دوباره · {amt}", askServer: "از گارسون خود بپرسید", askServer2: "لطفاً از گارسون خود بپرسید.", loadingBill: "در حال بارگذاری صورت‌حساب...", connecting: "در حال اتصال امن به رستوران.", invalidLink: "لینک نامعتبر است", invalidLinkBody: "لطفاً کد QR روی میز خود را دوباره اسکن کنید.", couldNotLoad: "صورت‌حساب بارگذاری نشد", couldNotLoadBody: "در حال تلاش دوباره… اگر ادامه داشت، از گارسون خود بپرسید.", billSoon: "صورت‌حساب شما به‌زودی اینجا نمایش داده می‌شود", billSoonBody: "به محض ثبت سفارش شما توسط گارسون، صورت‌حساب اینجا نمایش داده می‌شود.", posUnavailable: "صورت‌حساب موقتاً در دسترس نیست", posUnavailableBody: "الان نتوانستیم به سیستم رستوران وصل شویم. لطفاً از گارسون خود بپرسید — پرداخت پای صندوق هم ممکن است.", hungry: "گرسنه‌اید؟", hungryBody: "منو را ببینید و از سر میز خود سفارش دهید.", viewMenu: "🍽️ مشاهده منو", menuTab: "🍽️ منو", billTab: "💳 پرداخت صورت‌حساب", menuLoading: "در حال بارگذاری منو...", waitMoment: "لطفاً چند لحظه صبر کنید.", noMenu: "منو در دسترس نیست", menuTitle: "منو", menuSub: "برای افزودن، + را بزنید و سفارش خود را مستقیم به آشپزخانه بفرستید.", itemsInCart: "{n} قلم در سبد", itemsInCart_1: "۱ قلم در سبد", sending: "در حال ارسال...", sendOrder: "ارسال سفارش", orderSent: "سفارش به آشپزخانه ارسال شد ✓", orderDup: "سفارش قبلاً ثبت شده ✓", orderAskServer: "ممکن است سفارش قبلی‌تان به آشپزخانه رسیده باشد — لطفاً پیش از سفارش دوباره از گارسون خود بپرسید.", orderPartSent: "بخشی از سفارشتان از قبل در آشپزخانه بود — بقیه‌اش هم ارسال شد ✓", orderRestBlocked: "بخشی از سفارشتان در آشپزخانه است، اما بقیه‌اش ارسال نشد. لطفاً از گارسون خود بپرسید.", orderRestUnknown: "بخشی از سفارشتان در آشپزخانه است و ممکن است بقیه‌اش هم ارسال شده باشد — لطفاً پیش از سفارش دوباره از گارسون خود بپرسید.", orderClearBatch: "گارسون تأیید کرد — پاک کن و ادامه بده", splitPayment: "تقسیم پرداخت", splitFull: "کامل", splitEqual: "مساوی", splitCustom: "دلخواه", splitItems: "پرداخت گروهی", addTip: "افزودن انعام", tipNone: "هیچ‌کدام", itemizedBill: "صورت‌حساب جزئی", alreadyPaid: "پرداخت‌شده‌ها", paymentWord: "پرداخت", cardWord: "کارت", totalBill: "جمع صورت‌حساب", remainingDue: "مبلغ باقی‌مانده", fullBody: "پرداخت کامل مبلغ باقی‌مانده: {amt}", splitAmong: "تقسیم بین {n} نفر", yourShare: "سهم شما:", customAmount: "مبلغ دلخواه", myItemsHelp: "آیتم‌هایی را که داشتید انتخاب کنید — انتخاب شما روی گوشی همه سر میز نشان داده می‌شود تا چیزی دوبار پرداخت نشود. هر نفر آیتم‌های خودش را پرداخت می‌کند.", unconfirmedTitle: "پرداخت تأییدنشده", attentionTitle: "پرداخت نیاز به بررسی دارد", blockedBody: "گارسون شما می‌تواند این پرداخت را تأیید کند. می‌توانید «تلاش دوباره» را هم بزنید — دقیقاً همین پرداخت را دوباره بررسی می‌کند و دوبار از شما کم نمی‌شود.", unconfirmedBody: "تلاش قبلی شما ({amt} + {tip} انعام) تأیید نشد. تلاش دوباره دقیقاً همان پرداخت را می‌فرستد و دوبار از شما کم نمی‌شود.", paySuccess: "پرداخت موفق بود!", thanksDining: "ممنون که پیش ما بودید. پرداخت شما انجام شد.", billSettled: "صورت‌حساب تسویه شد ✓", billSettledBody: "ممنون که پیش ما بودید.", receiptSummary: "خلاصه رسید", totalSettled: "جمع تسویه‌شده", printReceipt: "🖨️ چاپ رسید", emailReceipt: "✉️ ایمیل رسید", sendReceipt: "ارسال رسید", receiptOptions: "رسید", printAndEmail: "🖨️✉️ چاپ + ایمیل", noReceipt: "رسید نمی‌خواهم", receiptPrinting: "در حال ارسال به چاپگر…", receiptPrintedOk: "رسیدتان سر میز در حال چاپ است ✓", receiptPrintUnavailable: "الان چاپگر این میز در دسترس نیست — گارسون می‌تواند رسید را برایتان چاپ کند.", receiptAlreadyPrinted: "رسیدتان قبلاً به چاپگر این میز فرستاده شده است.", receiptPrintFailed: "نشد به چاپگر برسیم. لطفاً از گارسون بپرسید.", noReceiptOk: "بدون رسید — همه‌چیز انجام شد ✓", howWasIt: "چطور بود؟", thanksExcl: "ممنون! 🎉", gladLoved: "خوشحالیم که راضی بودید.", googleReviewHelp: "یک نظر کوتاه در گوگل به مهمان‌های دیگر کمک می‌کند ما را پیدا کنند — فقط یک لحظه طول می‌کشد.", leaveGoogleReview: "⭐ ثبت نظر در گوگل", thanksFeedback: "ممنون از بازخوردتان", wellWork: "حتماً بهترش می‌کنیم.", commentPlaceholder: "چه چیزی می‌توانست بهتر باشد؟ (اختیاری)", sendFeedback: "ارسال بازخورد", loyaltyTitle: "باشگاه مشتریان", rewardUnlocked: "🎉 جایزه‌تان فعال شد!", showServer: "این صفحه را به گارسون نشان دهید.", moreVisits: "{n} بازدید دیگر تا {reward}", moreVisits_1: "۱ بازدید دیگر تا {reward}", joinLoyalty: "عضویت در باشگاه مشتریان 🎁", loyaltyHelp: "جایزه بگیرید — فقط شماره تلفن، بدون ساخت حساب.", phonePlaceholder: "شماره تلفن", countMyVisit: "ثبت بازدید من", joining: "در حال عضویت...", validPhone: "لطفاً یک شماره تلفن معتبر وارد کنید.", validEmail: "لطفاً یک ایمیل معتبر وارد کنید.", validAmount: "لطفاً یک مبلغ معتبر برای پرداخت انتخاب کنید.", paymentReceived: "پرداخت دریافت شد ✓ مانده: {amt}", receiptSentTo: "رسید به {email} ارسال شد ✓", declined: "کارت رد شد یا نتوانستیم از آن برداشت کنیم — از شما کم نشده است. لطفاً کارت دیگری امتحان کنید.", attemptFailed: "آن تلاش انجام نشد و از شما کم نشده است. لطفاً دوباره تلاش کنید یا کارت دیگری استفاده کنید.", unconfirmed: "نتوانستیم تأیید کنیم پرداخت شما انجام شده یا نه. روی «تلاش دوباره» بزنید — امن است: همان درخواست دوباره فرستاده می‌شود و دوبار از شما کم نمی‌شود.", askStaff: "نتوانستیم پرداخت شما را تأیید کنیم. لطفاً از گارسون بپرسید — دوباره پرداخت نکنید.", billChanged: "صورت‌حساب شما از آخرین تلاش پرداخت‌تان تغییر کرده است. اگر آن پرداخت انجام شده باشد، زیر «پرداخت‌شده‌ها» می‌بینیدش. لطفاً قبل از پرداخت دوباره، مانده را بررسی کنید.", cardNumber: "شماره کارت", checkCardDetails: "لطفاً مشخصات کارت خود را بررسی کنید.", loadMenuFailed: "منو بارگذاری نشد. لطفاً دوباره تلاش کنید.", joinFailed: "عضویت انجام نشد. لطفاً دوباره تلاش کنید.", ratingFailed: "بازخوردتان ارسال نشد. لطفاً دوباره تلاش کنید.", tapAgain: "مبلغ تغییر کرد — لطفاً برای بررسی، دوباره بزنید.", cancelWord: "لغو", taken: "گرفته شده", claimedProgress: "{n} از {total} آیتم انتخاب شده", paidSoFar: "پرداخت‌شده تا حالا: {amt} از {total}", justClaimed: "یکی سر میزتان همین الان این آیتم را انتخاب کرد.", claimFailed: "انتخابتان به‌روز نشد. لطفاً دوباره تلاش کنید.", shareTipTotal: "سهم {share} · انعام {tip} · جمع {total}", cappedNotice: "این مبلغ از مانده بیشتر است — مبلغ به {amt} محدود شد.", splitRest: "تقسیم مانده بین {n} نفر", yourShareOfCheck: "سهم شما از صورت‌حساب", tipWord: "انعام", cardUnavailable: "پرداخت با کارت در این مکان در دسترس نیست.", orderFailed: "سفارش ثبت نشد. لطفاً دوباره تلاش کنید.", payProcessFailed: "پرداخت انجام نشد.", cardEntryFailed: "ورود کارت ناموفق بود — لطفاً دوباره تلاش کنید.", receiptSendFailed: "رسید ارسال نشد. لطفاً دوباره تلاش کنید.", paymentCancelled: "پرداخت لغو شد.", walletUnavailable: "این روش پرداخت روی این دستگاه در دسترس نیست.", walletIncomplete: "پرداخت کامل نشد.", libraryFailed: "کتابخانه پرداخت بارگذاری نشد. لطفاً دوباره تلاش کنید.", tokenizeFailed: "کارت پردازش نشد. لطفاً دوباره تلاش کنید.", formStartFailed: "فرم پرداخت باز نشد.", cardProcessFailed: "کارت پردازش نشد.", billLabel: "صورت‌حساب {n}", payTimedOut: "زمان پرداخت تمام شد — لطفاً دوباره تلاش کنید. اگر پرداختی انجام شده باشد، زیر «پرداخت‌شده‌ها» می‌بینیدش." },
zh: { tableWord: "餐桌", secureNote: "🔒 安全支付 · 无需应用 · 无需账户", orPayWithCard: "或使用银行卡支付", payWord: "支付", payBtn: "支付 {amt}", processing: "正在处理付款...", retryPayment: "重试付款 · {amt}", askServer: "请询问您的服务员", askServer2: "请询问您的服务员。", loadingBill: "正在加载您的账单...", connecting: "正在安全连接到餐厅。", invalidLink: "链接无效", invalidLinkBody: "请重新扫描您桌上的二维码。", couldNotLoad: "无法加载您的账单", couldNotLoadBody: "正在重试…如果持续出现，请询问您的服务员。", billSoon: "您的账单很快会显示在这里", billSoonBody: "服务员下单后，您的账单会立即显示在这里。", posUnavailable: "账单暂时无法显示", posUnavailableBody: "暂时无法连接到餐厅系统。请询问您的服务员——您也可以在柜台付款。", hungry: "饿了吗？", hungryBody: "浏览菜单，直接在餐桌旁点餐。", viewMenu: "🍽️ 查看菜单", menuTab: "🍽️ 菜单", billTab: "💳 支付账单", menuLoading: "正在加载菜单...", waitMoment: "请稍等片刻。", noMenu: "暂无菜单", menuTitle: "菜单", menuSub: "点击 + 添加菜品，然后将订单直接发送到厨房。", itemsInCart: "购物车中有 {n} 件", itemsInCart_1: "购物车中有 1 件", sending: "正在发送...", sendOrder: "发送订单", orderSent: "订单已发送到厨房 ✓", orderDup: "订单已下 ✓", orderAskServer: "您之前的订单可能已经送到厨房 — 请先询问您的服务员，再重新下单。", orderPartSent: "您的部分菜品已在厨房 — 其余部分已发送 ✓", orderRestBlocked: "您的部分订单已在厨房，但其余部分未能发送。请询问您的服务员。", orderRestUnknown: "您的部分订单已在厨房，其余部分可能也已发送 — 请先询问您的服务员，再重新下单。", orderClearBatch: "服务员已确认 — 清除并继续", splitPayment: "分开付款", splitFull: "全额", splitEqual: "均分", splitCustom: "自定义", splitItems: "分组付款", addTip: "添加小费", tipNone: "无", itemizedBill: "详细账单", alreadyPaid: "已支付", paymentWord: "付款", cardWord: "银行卡", totalBill: "账单总额", remainingDue: "待付金额", fullBody: "支付全部剩余金额 {amt}。", splitAmong: "由 {n} 人分摊", yourShare: "您的份额：", customAmount: "自定义金额", myItemsHelp: "点击您点的菜品——您的选择会显示在桌上每个人的手机上，避免重复付款。每个人支付自己选的菜品。", unconfirmedTitle: "未确认的付款", attentionTitle: "付款需要处理", blockedBody: "您的服务员可以确认这笔付款。您也可以点击“重试付款”——它会重新核对这笔付款，不会重复收费。", unconfirmedBody: "您上次的付款（{amt} + 小费 {tip}）未得到确认。重试将重新发送同一笔付款，不会重复收费。", paySuccess: "付款成功！", thanksDining: "感谢您的光临。您的付款已处理。", billSettled: "账单已结清 ✓", billSettledBody: "感谢您的光临。", receiptSummary: "收据摘要", totalSettled: "已结总额", printReceipt: "🖨️ 打印收据", emailReceipt: "✉️ 邮件发送收据", sendReceipt: "发送收据", receiptOptions: "收据", printAndEmail: "🖨️✉️ 打印 + 邮件", noReceipt: "不需要收据", receiptPrinting: "正在发送到打印机…", receiptPrintedOk: "您的收据正在餐桌旁打印 ✓", receiptPrintUnavailable: "此桌目前无法打印——服务员可为您打印。", receiptAlreadyPrinted: "您的收据已发送到此桌的打印机。", receiptPrintFailed: "无法连接到打印机。请询问您的服务员。", noReceiptOk: "不需要收据——一切就绪 ✓", howWasIt: "体验如何？", thanksExcl: "谢谢！🎉", gladLoved: "很高兴您喜欢。", googleReviewHelp: "在 Google 上留下简短评价能帮助其他客人找到我们——只需片刻。", leaveGoogleReview: "⭐ 在 Google 上评价", thanksFeedback: "感谢您的反馈", wellWork: "我们会改进的。", commentPlaceholder: "哪些方面可以改进？（可选）", sendFeedback: "发送反馈", loyaltyTitle: "会员奖励", rewardUnlocked: "🎉 奖励已解锁！", showServer: "请将此屏幕展示给您的服务员。", moreVisits: "再来 {n} 次即可获得 {reward}", moreVisits_1: "再来 1 次即可获得 {reward}", joinLoyalty: "加入会员奖励 🎁", loyaltyHelp: "赢取奖励——只需手机号码，无需账户。", phonePlaceholder: "电话号码", countMyVisit: "记录我的到访", joining: "正在加入...", validPhone: "请输入有效的电话号码。", validEmail: "请输入有效的电子邮箱。", validAmount: "请选择有效的付款金额。", paymentReceived: "已收到付款 ✓ 剩余金额：{amt}", receiptSentTo: "收据已发送至 {email} ✓", declined: "银行卡被拒绝或无法扣款——您未被收费。请换一张卡重试。", attemptFailed: "该次尝试未成功，您未被收费。请重试或使用另一张卡。", unconfirmed: "我们无法确认您的付款是否成功。请点击“重试付款”——这是安全的：系统会重新发送同一请求，不会重复收费。", askStaff: "我们无法确认您的付款。请询问您的服务员——不要再次付款。", billChanged: "您的账单自上次付款尝试后已发生变化。如果那笔付款已成功，您会在“已支付”下看到它。请在再次付款前核对余额。", cardNumber: "卡号", checkCardDetails: "请检查您的银行卡信息。", loadMenuFailed: "无法加载菜单，请重试。", joinFailed: "无法加入，请重试。", ratingFailed: "您的反馈未能发送，请重试。", tapAgain: "金额已更改——请再次点击确认。", cancelWord: "取消", taken: "已被选", claimedProgress: "已选 {n} / {total} 件", paidSoFar: "已支付：{total} 中的 {amt}", justClaimed: "您桌上的另一位刚刚选了这道菜。", claimFailed: "无法更新您的选择。请重试。", shareTipTotal: "份额 {share} · 小费 {tip} · 总计 {total}", cappedNotice: "该金额超过了待付金额——已自动调整为 {amt}。", splitRest: "将剩余金额由 {n} 人分摊", yourShareOfCheck: "您应付的份额", tipWord: "小费", cardUnavailable: "此地点暂不支持银行卡支付。", orderFailed: "订单提交失败，请重试。", payProcessFailed: "付款未能处理。", cardEntryFailed: "银行卡输入失败——请重试。", receiptSendFailed: "收据发送失败，请重试。", paymentCancelled: "付款已取消。", walletUnavailable: "此设备不支持该付款方式。", walletIncomplete: "付款未完成。", libraryFailed: "付款组件加载失败，请重试。", tokenizeFailed: "银行卡处理失败，请重试。", formStartFailed: "无法打开付款表单。", cardProcessFailed: "银行卡无法处理。", billLabel: "账单 {n}", payTimedOut: "付款超时——请重试。如果付款已成功，您会在“已支付”下看到它。" },
hi: { tableWord: "टेबल", secureNote: "🔒 सुरक्षित भुगतान · ऐप की ज़रूरत नहीं · खाते की ज़रूरत नहीं", orPayWithCard: "या कार्ड से भुगतान करें", payWord: "भुगतान करें", payBtn: "{amt} का भुगतान करें", processing: "भुगतान संसाधित हो रहा है...", retryPayment: "फिर से प्रयास करें · {amt}", askServer: "अपने सर्वर से पूछें", askServer2: "कृपया अपने सर्वर से पूछें।", loadingBill: "आपका बिल लोड हो रहा है...", connecting: "रेस्तरां से सुरक्षित रूप से जुड़ रहे हैं।", invalidLink: "अमान्य लिंक", invalidLinkBody: "कृपया अपनी टेबल पर लगा QR कोड फिर से स्कैन करें।", couldNotLoad: "आपका बिल लोड नहीं हो सका", couldNotLoadBody: "फिर से कोशिश कर रहे हैं… अगर यह जारी रहे तो अपने सर्वर से पूछें।", billSoon: "आपका बिल जल्द ही यहाँ दिखाई देगा", billSoonBody: "जैसे ही सर्वर आपका ऑर्डर भेजेगा, बिल यहाँ दिखेगा।", posUnavailable: "बिल अस्थायी रूप से उपलब्ध नहीं है", posUnavailableBody: "हम अभी रेस्तरां के सिस्टम से कनेक्ट नहीं कर सके। कृपया अपने सर्वर से पूछें — आप काउंटर पर भी भुगतान कर सकते हैं।", hungry: "भूख लगी है?", hungryBody: "मेनू देखें और अपनी टेबल से ही ऑर्डर करें।", viewMenu: "🍽️ मेनू देखें", menuTab: "🍽️ मेनू", billTab: "💳 बिल चुकाएं", menuLoading: "मेनू लोड हो रहा है...", waitMoment: "कृपया कुछ देर प्रतीक्षा करें।", noMenu: "मेनू उपलब्ध नहीं है", menuTitle: "मेनू", menuSub: "+ दबाकर आइटम जोड़ें, फिर ऑर्डर सीधे रसोई में भेजें।", itemsInCart: "कार्ट में {n} आइटम", itemsInCart_1: "कार्ट में 1 आइटम", sending: "भेज रहे हैं...", sendOrder: "ऑर्डर भेजें", orderSent: "ऑर्डर रसोई में भेज दिया गया ✓", orderDup: "ऑर्डर पहले से दिया गया है ✓", orderAskServer: "आपका पिछला ऑर्डर शायद पहले से रसोई में हो — कृपया फिर से ऑर्डर करने से पहले अपने सर्वर से पूछें।", orderPartSent: "आपके ऑर्डर का एक हिस्सा पहले से रसोई में था — बाकी भेज दिया गया है ✓", orderRestBlocked: "आपके ऑर्डर का एक हिस्सा रसोई में है, लेकिन बाकी नहीं भेजा जा सका। कृपया अपने सर्वर से पूछें।", orderRestUnknown: "आपके ऑर्डर का एक हिस्सा रसोई में है, और बाकी भी शायद भेजा जा चुका हो — कृपया फिर से ऑर्डर करने से पहले अपने सर्वर से पूछें।", orderClearBatch: "सर्वर ने पुष्टि की — साफ़ करें और जारी रखें", splitPayment: "भुगतान बाँटें", splitFull: "पूरा", splitEqual: "बराबर", splitCustom: "कस्टम", splitItems: "ग्रुप पेमेंट", addTip: "टिप जोड़ें", tipNone: "कोई नहीं", itemizedBill: "विस्तृत बिल", alreadyPaid: "पहले से भुगतान किया गया", paymentWord: "भुगतान", cardWord: "कार्ड", totalBill: "कुल बिल", remainingDue: "शेष राशि", fullBody: "पूरी शेष राशि {amt} का भुगतान कर रहे हैं।", splitAmong: "{n} लोगों में बाँटें", yourShare: "आपका हिस्सा:", customAmount: "कस्टम राशि", myItemsHelp: "आपने जो खाया, उसे चुनें — आपकी पसंद टेबल पर सबके फ़ोन पर दिखेगी, ताकि कोई चीज़ दो बार न चुकाई जाए। हर कोई अपने चुने आइटम का भुगतान करता है।", unconfirmedTitle: "अपुष्ट भुगतान", attentionTitle: "भुगतान पर ध्यान देना ज़रूरी है", blockedBody: "आपका सर्वर इस भुगतान की पुष्टि कर सकता है। आप “फिर से प्रयास करें” भी दबा सकते हैं — यह ठीक इसी भुगतान की फिर से जांच करता है और आपसे दो बार पैसे नहीं कटेंगे।", unconfirmedBody: "आपका पिछला प्रयास ({amt} + {tip} टिप) पक्का नहीं हुआ। फिर से प्रयास करने पर वही भुगतान दोबारा भेजा जाएगा और आपसे दो बार पैसे नहीं कटेंगे।", paySuccess: "भुगतान सफल!", thanksDining: "हमारे यहाँ भोजन करने के लिए धन्यवाद। आपका भुगतान हो गया है।", billSettled: "बिल चुकाया गया ✓", billSettledBody: "हमारे यहाँ भोजन करने के लिए धन्यवाद।", receiptSummary: "रसीद सारांश", totalSettled: "कुल निपटान", printReceipt: "🖨️ रसीद प्रिंट करें", emailReceipt: "✉️ रसीद ईमेल करें", sendReceipt: "रसीद भेजें", receiptOptions: "रसीद", printAndEmail: "🖨️✉️ प्रिंट + ईमेल", noReceipt: "रसीद नहीं चाहिए", receiptPrinting: "प्रिंटर को भेज रहे हैं…", receiptPrintedOk: "आपकी रसीद आपकी टेबल पर प्रिंट हो रही है ✓", receiptPrintUnavailable: "इस टेबल पर अभी प्रिंट उपलब्ध नहीं है — आपका सर्वर प्रिंट कर देगा।", receiptAlreadyPrinted: "आपकी रसीद पहले ही इस टेबल के प्रिंटर पर भेज दी गई है।", receiptPrintFailed: "प्रिंटर तक नहीं पहुँच सके। कृपया अपने सर्वर से पूछें।", noReceiptOk: "रसीद नहीं — सब हो गया ✓", howWasIt: "कैसा रहा?", thanksExcl: "धन्यवाद! 🎉", gladLoved: "खुशी है कि आपको पसंद आया।", googleReviewHelp: "Google पर एक छोटी समीक्षा अन्य मेहमानों को हमें खोजने में मदद करती है — इसमें बस एक पल लगता है।", leaveGoogleReview: "⭐ Google पर समीक्षा दें", thanksFeedback: "आपकी प्रतिक्रिया के लिए धन्यवाद", wellWork: "हम इस पर काम करेंगे।", commentPlaceholder: "क्या बेहतर हो सकता था? (वैकल्पिक)", sendFeedback: "प्रतिक्रिया भेजें", loyaltyTitle: "लॉयल्टी", rewardUnlocked: "🎉 इनाम अनलॉक हो गया!", showServer: "यह स्क्रीन अपने सर्वर को दिखाएं।", moreVisits: "{reward} के लिए {n} और विज़िट", moreVisits_1: "{reward} के लिए 1 और विज़िट", joinLoyalty: "लॉयल्टी से जुड़ें 🎁", loyaltyHelp: "इनाम पाएं — सिर्फ़ आपका फ़ोन नंबर, कोई खाता नहीं।", phonePlaceholder: "फ़ोन नंबर", countMyVisit: "मेरी विज़िट गिनें", joining: "जुड़ रहे हैं...", validPhone: "कृपया मान्य फ़ोन नंबर डालें।", validEmail: "कृपया मान्य ईमेल पता डालें।", validAmount: "कृपया भुगतान के लिए मान्य राशि चुनें।", paymentReceived: "भुगतान मिल गया ✓ शेष राशि: {amt}", receiptSentTo: "रसीद {email} पर भेज दी गई ✓", declined: "कार्ड अस्वीकार हुआ या चार्ज नहीं हो सका — आपसे पैसे नहीं कटे। कृपया दूसरा कार्ड आज़माएं।", attemptFailed: "वह प्रयास सफल नहीं हुआ और आपसे पैसे नहीं कटे। कृपया फिर से प्रयास करें या दूसरा कार्ड उपयोग करें।", unconfirmed: "हम पुष्टि नहीं कर सके कि आपका भुगतान हुआ या नहीं। “फिर से प्रयास करें” दबाएं — यह सुरक्षित है: वही अनुरोध दोबारा भेजा जाएगा और आपसे दो बार पैसे नहीं कटेंगे।", askStaff: "हम आपके भुगतान की पुष्टि नहीं कर सके। कृपया अपने सर्वर से पूछें — दोबारा भुगतान न करें।", billChanged: "आपके पिछले भुगतान प्रयास के बाद बिल बदल गया है। अगर वह भुगतान हो गया होगा तो वह “पहले से भुगतान किया गया” के नीचे दिखेगा। दोबारा भुगतान से पहले शेष राशि जांच लें।", cardNumber: "कार्ड नंबर", checkCardDetails: "कृपया अपने कार्ड का विवरण जांचें।", loadMenuFailed: "मेनू लोड नहीं हो सका। कृपया फिर से प्रयास करें।", joinFailed: "जुड़ नहीं सके। कृपया फिर से प्रयास करें।", ratingFailed: "आपकी प्रतिक्रिया भेजी नहीं जा सकी। कृपया फिर से प्रयास करें।", tapAgain: "कुल राशि बदल गई है — कृपया समीक्षा के लिए फिर से टैप करें।", cancelWord: "रद्द करें", taken: "लिया गया", claimedProgress: "{total} में से {n} आइटम चुने गए", paidSoFar: "अब तक भुगतान: {total} में से {amt}", justClaimed: "आपकी टेबल पर किसी ने अभी-अभी यह आइटम चुन लिया।", claimFailed: "आपकी पसंद अपडेट नहीं हो सकी। कृपया फिर से प्रयास करें।", shareTipTotal: "हिस्सा {share} · टिप {tip} · कुल {total}", cappedNotice: "यह राशि शेष राशि से अधिक है — राशि {amt} तक सीमित कर दी गई है।", splitRest: "शेष राशि {n} लोगों में बाँटें", yourShareOfCheck: "बिल में आपका हिस्सा", tipWord: "टिप", cardUnavailable: "इस स्थान पर कार्ड भुगतान उपलब्ध नहीं है।", orderFailed: "ऑर्डर नहीं दिया जा सका। कृपया फिर से प्रयास करें।", payProcessFailed: "भुगतान संसाधित नहीं हो सका।", cardEntryFailed: "कार्ड प्रविष्टि विफल — कृपया फिर से प्रयास करें।", receiptSendFailed: "रसीद नहीं भेजी जा सकी। कृपया फिर से प्रयास करें।", paymentCancelled: "भुगतान रद्द हो गया।", walletUnavailable: "यह भुगतान विकल्प इस डिवाइस पर उपलब्ध नहीं है।", walletIncomplete: "भुगतान पूरा नहीं हुआ।", libraryFailed: "भुगतान लाइब्रेरी लोड नहीं हो सकी। कृपया फिर से प्रयास करें।", tokenizeFailed: "कार्ड संसाधित नहीं हो सका। कृपया फिर से प्रयास करें।", formStartFailed: "भुगतान फ़ॉर्म शुरू नहीं हो सका।", cardProcessFailed: "कार्ड संसाधित नहीं हो सका।", billLabel: "बिल {n}", payTimedOut: "भुगतान का समय समाप्त हो गया — कृपया फिर से प्रयास करें। अगर भुगतान हो गया होगा तो वह “पहले से भुगतान किया गया” के नीचे दिखेगा।" },
pa: { tableWord: "ਮੇਜ਼", secureNote: "🔒 ਸੁਰੱਖਿਅਤ ਭੁਗਤਾਨ · ਐਪ ਦੀ ਲੋੜ ਨਹੀਂ · ਖਾਤੇ ਦੀ ਲੋੜ ਨਹੀਂ", orPayWithCard: "ਜਾਂ ਕਾਰਡ ਨਾਲ ਭੁਗਤਾਨ ਕਰੋ", payWord: "ਭੁਗਤਾਨ ਕਰੋ", payBtn: "{amt} ਦਾ ਭੁਗਤਾਨ ਕਰੋ", processing: "ਭੁਗਤਾਨ ਦੀ ਪ੍ਰਕਿਰਿਆ ਚੱਲ ਰਹੀ ਹੈ...", retryPayment: "ਮੁੜ ਕੋਸ਼ਿਸ਼ ਕਰੋ · {amt}", askServer: "ਆਪਣੇ ਸਰਵਰ ਨੂੰ ਪੁੱਛੋ", askServer2: "ਕਿਰਪਾ ਕਰਕੇ ਆਪਣੇ ਸਰਵਰ ਨੂੰ ਪੁੱਛੋ।", loadingBill: "ਤੁਹਾਡਾ ਬਿੱਲ ਲੋਡ ਹੋ ਰਿਹਾ ਹੈ...", connecting: "ਰੈਸਟੋਰੈਂਟ ਨਾਲ ਸੁਰੱਖਿਅਤ ਢੰਗ ਨਾਲ ਜੁੜ ਰਹੇ ਹਾਂ।", invalidLink: "ਅਵੈਧ ਲਿੰਕ", invalidLinkBody: "ਕਿਰਪਾ ਕਰਕੇ ਆਪਣੀ ਮੇਜ਼ 'ਤੇ ਲੱਗਾ QR ਕੋਡ ਮੁੜ ਸਕੈਨ ਕਰੋ।", couldNotLoad: "ਤੁਹਾਡਾ ਬਿੱਲ ਲੋਡ ਨਹੀਂ ਹੋ ਸਕਿਆ", couldNotLoadBody: "ਮੁੜ ਕੋਸ਼ਿਸ਼ ਕਰ ਰਹੇ ਹਾਂ… ਜੇ ਇਹ ਜਾਰੀ ਰਹੇ ਤਾਂ ਆਪਣੇ ਸਰਵਰ ਨੂੰ ਪੁੱਛੋ।", billSoon: "ਤੁਹਾਡਾ ਬਿੱਲ ਜਲਦੀ ਹੀ ਇੱਥੇ ਦਿਖਾਈ ਦੇਵੇਗਾ", billSoonBody: "ਜਿਵੇਂ ਹੀ ਸਰਵਰ ਤੁਹਾਡਾ ਆਰਡਰ ਭੇਜੇਗਾ, ਬਿੱਲ ਇੱਥੇ ਦਿਖੇਗਾ।", posUnavailable: "ਬਿੱਲ ਅਸਥਾਈ ਤੌਰ 'ਤੇ ਉਪਲਬਧ ਨਹੀਂ ਹੈ", posUnavailableBody: "ਅਸੀਂ ਹੁਣੇ ਰੈਸਟੋਰੈਂਟ ਦੇ ਸਿਸਟਮ ਨਾਲ ਕਨੈਕਟ ਨਹੀਂ ਕਰ ਸਕੇ। ਕਿਰਪਾ ਕਰਕੇ ਆਪਣੇ ਸਰਵਰ ਨੂੰ ਪੁੱਛੋ — ਤੁਸੀਂ ਕਾਊਂਟਰ 'ਤੇ ਵੀ ਭੁਗਤਾਨ ਕਰ ਸਕਦੇ ਹੋ।", hungry: "ਭੁੱਖ ਲੱਗੀ ਹੈ?", hungryBody: "ਮੇਨੂ ਵੇਖੋ ਅਤੇ ਆਪਣੀ ਮੇਜ਼ ਤੋਂ ਹੀ ਆਰਡਰ ਕਰੋ।", viewMenu: "🍽️ ਮੇਨੂ ਵੇਖੋ", menuTab: "🍽️ ਮੇਨੂ", billTab: "💳 ਬਿੱਲ ਭਰੋ", menuLoading: "ਮੇਨੂ ਲੋਡ ਹੋ ਰਿਹਾ ਹੈ...", waitMoment: "ਕਿਰਪਾ ਕਰਕੇ ਥੋੜ੍ਹੀ ਦੇਰ ਉਡੀਕ ਕਰੋ।", noMenu: "ਮੇਨੂ ਉਪਲਬਧ ਨਹੀਂ ਹੈ", menuTitle: "ਮੇਨੂ", menuSub: "+ ਦਬਾ ਕੇ ਆਈਟਮਾਂ ਜੋੜੋ, ਫਿਰ ਆਰਡਰ ਸਿੱਧਾ ਰਸੋਈ ਵਿੱਚ ਭੇਜੋ।", itemsInCart: "ਕਾਰਟ ਵਿੱਚ {n} ਆਈਟਮਾਂ", itemsInCart_1: "ਕਾਰਟ ਵਿੱਚ 1 ਆਈਟਮ", sending: "ਭੇਜ ਰਹੇ ਹਾਂ...", sendOrder: "ਆਰਡਰ ਭੇਜੋ", orderSent: "ਆਰਡਰ ਰਸੋਈ ਵਿੱਚ ਭੇਜ ਦਿੱਤਾ ਗਿਆ ✓", orderDup: "ਆਰਡਰ ਪਹਿਲਾਂ ਹੀ ਦਿੱਤਾ ਗਿਆ ਹੈ ✓", orderAskServer: "ਤੁਹਾਡਾ ਪਿਛਲਾ ਆਰਡਰ ਸ਼ਾਇਦ ਪਹਿਲਾਂ ਹੀ ਰਸੋਈ ਵਿੱਚ ਹੋਵੇ — ਕਿਰਪਾ ਕਰਕੇ ਦੁਬਾਰਾ ਆਰਡਰ ਕਰਨ ਤੋਂ ਪਹਿਲਾਂ ਆਪਣੇ ਸਰਵਰ ਨੂੰ ਪੁੱਛੋ।", orderPartSent: "ਤੁਹਾਡੇ ਆਰਡਰ ਦਾ ਇੱਕ ਹਿੱਸਾ ਪਹਿਲਾਂ ਹੀ ਰਸੋਈ ਵਿੱਚ ਸੀ — ਬਾਕੀ ਭੇਜ ਦਿੱਤਾ ਗਿਆ ਹੈ ✓", orderRestBlocked: "ਤੁਹਾਡੇ ਆਰਡਰ ਦਾ ਇੱਕ ਹਿੱਸਾ ਰਸੋਈ ਵਿੱਚ ਹੈ, ਪਰ ਬਾਕੀ ਨਹੀਂ ਭੇਜਿਆ ਜਾ ਸਕਿਆ। ਕਿਰਪਾ ਕਰਕੇ ਆਪਣੇ ਸਰਵਰ ਨੂੰ ਪੁੱਛੋ।", orderRestUnknown: "ਤੁਹਾਡੇ ਆਰਡਰ ਦਾ ਇੱਕ ਹਿੱਸਾ ਰਸੋਈ ਵਿੱਚ ਹੈ, ਅਤੇ ਬਾਕੀ ਵੀ ਸ਼ਾਇਦ ਭੇਜਿਆ ਜਾ ਚੁੱਕਾ ਹੋਵੇ — ਕਿਰਪਾ ਕਰਕੇ ਦੁਬਾਰਾ ਆਰਡਰ ਕਰਨ ਤੋਂ ਪਹਿਲਾਂ ਆਪਣੇ ਸਰਵਰ ਨੂੰ ਪੁੱਛੋ।", orderClearBatch: "ਸਰਵਰ ਨੇ ਪੁਸ਼ਟੀ ਕੀਤੀ — ਸਾਫ਼ ਕਰੋ ਅਤੇ ਜਾਰੀ ਰੱਖੋ", splitPayment: "ਭੁਗਤਾਨ ਵੰਡੋ", splitFull: "ਪੂਰਾ", splitEqual: "ਬਰਾਬਰ", splitCustom: "ਕਸਟਮ", splitItems: "ਗਰੁੱਪ ਭੁਗਤਾਨ", addTip: "ਟਿੱਪ ਜੋੜੋ", tipNone: "ਕੋਈ ਨਹੀਂ", itemizedBill: "ਵਿਸਤ੍ਰਿਤ ਬਿੱਲ", alreadyPaid: "ਪਹਿਲਾਂ ਹੀ ਭੁਗਤਾਨ ਕੀਤਾ", paymentWord: "ਭੁਗਤਾਨ", cardWord: "ਕਾਰਡ", totalBill: "ਕੁੱਲ ਬਿੱਲ", remainingDue: "ਬਾਕੀ ਰਕਮ", fullBody: "ਪੂਰੀ ਬਾਕੀ ਰਕਮ {amt} ਦਾ ਭੁਗਤਾਨ ਕਰ ਰਹੇ ਹੋ।", splitAmong: "{n} ਲੋਕਾਂ ਵਿੱਚ ਵੰਡੋ", yourShare: "ਤੁਹਾਡਾ ਹਿੱਸਾ:", customAmount: "ਕਸਟਮ ਰਕਮ", myItemsHelp: "ਜੋ ਤੁਸੀਂ ਖਾਧਾ, ਉਹ ਚੁਣੋ — ਤੁਹਾਡੀ ਚੋਣ ਮੇਜ਼ 'ਤੇ ਸਭ ਦੇ ਫ਼ੋਨ 'ਤੇ ਦਿਖੇਗੀ, ਤਾਂ ਜੋ ਕੁਝ ਵੀ ਦੋ ਵਾਰ ਨਾ ਚੁਕਾਇਆ ਜਾਵੇ। ਹਰ ਕੋਈ ਆਪਣੀਆਂ ਚੁਣੀਆਂ ਆਈਟਮਾਂ ਦਾ ਭੁਗਤਾਨ ਕਰਦਾ ਹੈ।", unconfirmedTitle: "ਅਪੁਸ਼ਟ ਭੁਗਤਾਨ", attentionTitle: "ਭੁਗਤਾਨ 'ਤੇ ਧਿਆਨ ਦੇਣਾ ਜ਼ਰੂਰੀ ਹੈ", blockedBody: "ਤੁਹਾਡਾ ਸਰਵਰ ਇਸ ਭੁਗਤਾਨ ਦੀ ਪੁਸ਼ਟੀ ਕਰ ਸਕਦਾ ਹੈ। ਤੁਸੀਂ “ਮੁੜ ਕੋਸ਼ਿਸ਼ ਕਰੋ” ਵੀ ਦਬਾ ਸਕਦੇ ਹੋ — ਇਹ ਠੀਕ ਇਸੇ ਭੁਗਤਾਨ ਦੀ ਮੁੜ ਜਾਂਚ ਕਰਦਾ ਹੈ ਅਤੇ ਤੁਹਾਡੇ ਤੋਂ ਦੋ ਵਾਰ ਪੈਸੇ ਨਹੀਂ ਕੱਟੇ ਜਾਣਗੇ।", unconfirmedBody: "ਤੁਹਾਡੀ ਪਿਛਲੀ ਕੋਸ਼ਿਸ਼ ({amt} + {tip} ਟਿੱਪ) ਪੱਕੀ ਨਹੀਂ ਹੋਈ। ਮੁੜ ਕੋਸ਼ਿਸ਼ ਕਰਨ 'ਤੇ ਉਹੀ ਭੁਗਤਾਨ ਮੁੜ ਭੇਜਿਆ ਜਾਵੇਗਾ ਅਤੇ ਤੁਹਾਡੇ ਤੋਂ ਦੋ ਵਾਰ ਪੈਸੇ ਨਹੀਂ ਕੱਟੇ ਜਾਣਗੇ।", paySuccess: "ਭੁਗਤਾਨ ਸਫਲ!", thanksDining: "ਸਾਡੇ ਇੱਥੇ ਖਾਣਾ ਖਾਣ ਲਈ ਧੰਨਵਾਦ। ਤੁਹਾਡਾ ਭੁਗਤਾਨ ਹੋ ਗਿਆ ਹੈ।", billSettled: "ਬਿੱਲ ਦਾ ਨਿਪਟਾਰਾ ਹੋ ਗਿਆ ✓", billSettledBody: "ਸਾਡੇ ਇੱਥੇ ਖਾਣਾ ਖਾਣ ਲਈ ਧੰਨਵਾਦ।", receiptSummary: "ਰਸੀਦ ਸਾਰ", totalSettled: "ਕੁੱਲ ਨਿਪਟਾਰਾ", printReceipt: "🖨️ ਰਸੀਦ ਪ੍ਰਿੰਟ ਕਰੋ", emailReceipt: "✉️ ਰਸੀਦ ਈਮੇਲ ਕਰੋ", sendReceipt: "ਰਸੀਦ ਭੇਜੋ", receiptOptions: "ਰਸੀਦ", printAndEmail: "🖨️✉️ ਪ੍ਰਿੰਟ + ਈਮੇਲ", noReceipt: "ਰਸੀਦ ਨਹੀਂ ਚਾਹੀਦੀ", receiptPrinting: "ਪ੍ਰਿੰਟਰ ਨੂੰ ਭੇਜ ਰਹੇ ਹਾਂ…", receiptPrintedOk: "ਤੁਹਾਡੀ ਰਸੀਦ ਤੁਹਾਡੀ ਮੇਜ਼ 'ਤੇ ਪ੍ਰਿੰਟ ਹੋ ਰਹੀ ਹੈ ✓", receiptPrintUnavailable: "ਇਸ ਮੇਜ਼ 'ਤੇ ਹੁਣ ਪ੍ਰਿੰਟ ਉਪਲਬਧ ਨਹੀਂ — ਤੁਹਾਡਾ ਸਰਵਰ ਪ੍ਰਿੰਟ ਕਰ ਦੇਵੇਗਾ।", receiptAlreadyPrinted: "ਤੁਹਾਡੀ ਰਸੀਦ ਪਹਿਲਾਂ ਹੀ ਇਸ ਮੇਜ਼ ਦੇ ਪ੍ਰਿੰਟਰ 'ਤੇ ਭੇਜੀ ਜਾ ਚੁੱਕੀ ਹੈ।", receiptPrintFailed: "ਪ੍ਰਿੰਟਰ ਤੱਕ ਨਹੀਂ ਪਹੁੰਚ ਸਕੇ। ਕਿਰਪਾ ਕਰਕੇ ਆਪਣੇ ਸਰਵਰ ਨੂੰ ਪੁੱਛੋ।", noReceiptOk: "ਰਸੀਦ ਨਹੀਂ — ਸਭ ਹੋ ਗਿਆ ✓", howWasIt: "ਕਿਵੇਂ ਰਿਹਾ?", thanksExcl: "ਧੰਨਵਾਦ! 🎉", gladLoved: "ਖੁਸ਼ੀ ਹੈ ਕਿ ਤੁਹਾਨੂੰ ਪਸੰਦ ਆਇਆ।", googleReviewHelp: "Google 'ਤੇ ਛੋਟੀ ਸਮੀਖਿਆ ਹੋਰ ਮਹਿਮਾਨਾਂ ਨੂੰ ਸਾਨੂੰ ਲੱਭਣ ਵਿੱਚ ਮਦਦ ਕਰਦੀ ਹੈ — ਬਸ ਇੱਕ ਪਲ ਲੱਗਦਾ ਹੈ।", leaveGoogleReview: "⭐ Google 'ਤੇ ਸਮੀਖਿਆ ਦਿਓ", thanksFeedback: "ਤੁਹਾਡੀ ਪ੍ਰਤੀਕਿਰਿਆ ਲਈ ਧੰਨਵਾਦ", wellWork: "ਅਸੀਂ ਇਸ 'ਤੇ ਕੰਮ ਕਰਾਂਗੇ।", commentPlaceholder: "ਕੀ ਬਿਹਤਰ ਹੋ ਸਕਦਾ ਸੀ? (ਵਿਕਲਪਿਕ)", sendFeedback: "ਪ੍ਰਤੀਕਿਰਿਆ ਭੇਜੋ", loyaltyTitle: "ਲਾਇਲਟੀ", rewardUnlocked: "🎉 ਇਨਾਮ ਅਨਲੌਕ ਹੋ ਗਿਆ!", showServer: "ਇਹ ਸਕਰੀਨ ਆਪਣੇ ਸਰਵਰ ਨੂੰ ਵਿਖਾਓ।", moreVisits: "{reward} ਲਈ ਹੋਰ {n} ਵਿਜ਼ਿਟ", moreVisits_1: "{reward} ਲਈ ਹੋਰ 1 ਵਿਜ਼ਿਟ", joinLoyalty: "ਲਾਇਲਟੀ ਵਿੱਚ ਸ਼ਾਮਲ ਹੋਵੋ 🎁", loyaltyHelp: "ਇਨਾਮ ਪਾਓ — ਸਿਰਫ਼ ਤੁਹਾਡਾ ਫ਼ੋਨ ਨੰਬਰ, ਕੋਈ ਖਾਤਾ ਨਹੀਂ।", phonePlaceholder: "ਫ਼ੋਨ ਨੰਬਰ", countMyVisit: "ਮੇਰੀ ਵਿਜ਼ਿਟ ਗਿਣੋ", joining: "ਸ਼ਾਮਲ ਹੋ ਰਹੇ ਹਾਂ...", validPhone: "ਕਿਰਪਾ ਕਰਕੇ ਸਹੀ ਫ਼ੋਨ ਨੰਬਰ ਦਰਜ ਕਰੋ।", validEmail: "ਕਿਰਪਾ ਕਰਕੇ ਸਹੀ ਈਮੇਲ ਪਤਾ ਦਰਜ ਕਰੋ।", validAmount: "ਕਿਰਪਾ ਕਰਕੇ ਭੁਗਤਾਨ ਲਈ ਸਹੀ ਰਕਮ ਚੁਣੋ।", paymentReceived: "ਭੁਗਤਾਨ ਮਿਲ ਗਿਆ ✓ ਬਾਕੀ ਰਕਮ: {amt}", receiptSentTo: "ਰਸੀਦ {email} 'ਤੇ ਭੇਜ ਦਿੱਤੀ ਗਈ ✓", declined: "ਕਾਰਡ ਅਸਵੀਕਾਰ ਹੋਇਆ ਜਾਂ ਚਾਰਜ ਨਹੀਂ ਹੋ ਸਕਿਆ — ਤੁਹਾਡੇ ਤੋਂ ਪੈਸੇ ਨਹੀਂ ਕੱਟੇ। ਕਿਰਪਾ ਕਰਕੇ ਹੋਰ ਕਾਰਡ ਅਜ਼ਮਾਓ।", attemptFailed: "ਉਹ ਕੋਸ਼ਿਸ਼ ਸਫਲ ਨਹੀਂ ਹੋਈ ਅਤੇ ਤੁਹਾਡੇ ਤੋਂ ਪੈਸੇ ਨਹੀਂ ਕੱਟੇ। ਕਿਰਪਾ ਕਰਕੇ ਮੁੜ ਕੋਸ਼ਿਸ਼ ਕਰੋ ਜਾਂ ਹੋਰ ਕਾਰਡ ਵਰਤੋ।", unconfirmed: "ਅਸੀਂ ਪੁਸ਼ਟੀ ਨਹੀਂ ਕਰ ਸਕੇ ਕਿ ਤੁਹਾਡਾ ਭੁਗਤਾਨ ਹੋਇਆ ਜਾਂ ਨਹੀਂ। “ਮੁੜ ਕੋਸ਼ਿਸ਼ ਕਰੋ” ਦਬਾਓ — ਇਹ ਸੁਰੱਖਿਅਤ ਹੈ: ਉਹੀ ਬੇਨਤੀ ਮੁੜ ਭੇਜੀ ਜਾਵੇਗੀ ਅਤੇ ਤੁਹਾਡੇ ਤੋਂ ਦੋ ਵਾਰ ਪੈਸੇ ਨਹੀਂ ਕੱਟੇ ਜਾਣਗੇ।", askStaff: "ਅਸੀਂ ਤੁਹਾਡੇ ਭੁਗਤਾਨ ਦੀ ਪੁਸ਼ਟੀ ਨਹੀਂ ਕਰ ਸਕੇ। ਕਿਰਪਾ ਕਰਕੇ ਆਪਣੇ ਸਰਵਰ ਨੂੰ ਪੁੱਛੋ — ਮੁੜ ਭੁਗਤਾਨ ਨਾ ਕਰੋ।", billChanged: "ਤੁਹਾਡੀ ਪਿਛਲੀ ਭੁਗਤਾਨ ਕੋਸ਼ਿਸ਼ ਤੋਂ ਬਾਅਦ ਬਿੱਲ ਬਦਲ ਗਿਆ ਹੈ। ਜੇ ਉਹ ਭੁਗਤਾਨ ਹੋ ਗਿਆ ਹੋਵੇਗਾ ਤਾਂ ਉਹ “ਪਹਿਲਾਂ ਹੀ ਭੁਗਤਾਨ ਕੀਤਾ” ਹੇਠ ਦਿਖੇਗਾ। ਮੁੜ ਭੁਗਤਾਨ ਤੋਂ ਪਹਿਲਾਂ ਬਾਕੀ ਰਕਮ ਵੇਖ ਲਓ।", cardNumber: "ਕਾਰਡ ਨੰਬਰ", checkCardDetails: "ਕਿਰਪਾ ਕਰਕੇ ਆਪਣੇ ਕਾਰਡ ਦੇ ਵੇਰਵੇ ਜਾਂਚੋ।", loadMenuFailed: "ਮੇਨੂ ਲੋਡ ਨਹੀਂ ਹੋ ਸਕਿਆ। ਕਿਰਪਾ ਕਰਕੇ ਮੁੜ ਕੋਸ਼ਿਸ਼ ਕਰੋ।", joinFailed: "ਸ਼ਾਮਲ ਨਹੀਂ ਹੋ ਸਕੇ। ਕਿਰਪਾ ਕਰਕੇ ਮੁੜ ਕੋਸ਼ਿਸ਼ ਕਰੋ।", ratingFailed: "ਤੁਹਾਡੀ ਪ੍ਰਤੀਕਿਰਿਆ ਭੇਜੀ ਨਹੀਂ ਜਾ ਸਕੀ। ਕਿਰਪਾ ਕਰਕੇ ਮੁੜ ਕੋਸ਼ਿਸ਼ ਕਰੋ।", tapAgain: "ਕੁੱਲ ਰਕਮ ਬਦਲ ਗਈ ਹੈ — ਕਿਰਪਾ ਕਰਕੇ ਜਾਂਚ ਲਈ ਮੁੜ ਟੈਪ ਕਰੋ।", cancelWord: "ਰੱਦ ਕਰੋ", taken: "ਲਿਆ ਗਿਆ", claimedProgress: "{total} ਵਿੱਚੋਂ {n} ਆਈਟਮਾਂ ਚੁਣੀਆਂ ਗਈਆਂ", paidSoFar: "ਹੁਣ ਤੱਕ ਭੁਗਤਾਨ: {total} ਵਿੱਚੋਂ {amt}", justClaimed: "ਤੁਹਾਡੀ ਮੇਜ਼ 'ਤੇ ਕਿਸੇ ਨੇ ਹੁਣੇ ਇਹ ਆਈਟਮ ਚੁਣ ਲਈ ਹੈ।", claimFailed: "ਤੁਹਾਡੀ ਚੋਣ ਅਪਡੇਟ ਨਹੀਂ ਹੋ ਸਕੀ। ਕਿਰਪਾ ਕਰਕੇ ਮੁੜ ਕੋਸ਼ਿਸ਼ ਕਰੋ।", shareTipTotal: "ਹਿੱਸਾ {share} · ਟਿੱਪ {tip} · ਕੁੱਲ {total}", cappedNotice: "ਇਹ ਰਕਮ ਬਾਕੀ ਰਕਮ ਤੋਂ ਵੱਧ ਹੈ — ਰਕਮ {amt} ਤੱਕ ਸੀਮਿਤ ਕਰ ਦਿੱਤੀ ਗਈ ਹੈ।", splitRest: "ਬਾਕੀ ਰਕਮ {n} ਲੋਕਾਂ ਵਿੱਚ ਵੰਡੋ", yourShareOfCheck: "ਬਿੱਲ ਵਿੱਚ ਤੁਹਾਡਾ ਹਿੱਸਾ", tipWord: "ਟਿੱਪ", cardUnavailable: "ਇਸ ਸਥਾਨ 'ਤੇ ਕਾਰਡ ਭੁਗਤਾਨ ਉਪਲਬਧ ਨਹੀਂ ਹੈ।", orderFailed: "ਆਰਡਰ ਨਹੀਂ ਦਿੱਤਾ ਜਾ ਸਕਿਆ। ਕਿਰਪਾ ਕਰਕੇ ਮੁੜ ਕੋਸ਼ਿਸ਼ ਕਰੋ।", payProcessFailed: "ਭੁਗਤਾਨ ਦੀ ਪ੍ਰਕਿਰਿਆ ਨਹੀਂ ਹੋ ਸਕੀ।", cardEntryFailed: "ਕਾਰਡ ਐਂਟਰੀ ਅਸਫਲ — ਕਿਰਪਾ ਕਰਕੇ ਮੁੜ ਕੋਸ਼ਿਸ਼ ਕਰੋ।", receiptSendFailed: "ਰਸੀਦ ਨਹੀਂ ਭੇਜੀ ਜਾ ਸਕੀ। ਕਿਰਪਾ ਕਰਕੇ ਮੁੜ ਕੋਸ਼ਿਸ਼ ਕਰੋ।", paymentCancelled: "ਭੁਗਤਾਨ ਰੱਦ ਹੋ ਗਿਆ।", walletUnavailable: "ਇਹ ਭੁਗਤਾਨ ਵਿਕਲਪ ਇਸ ਡਿਵਾਈਸ 'ਤੇ ਉਪਲਬਧ ਨਹੀਂ ਹੈ।", walletIncomplete: "ਭੁਗਤਾਨ ਪੂਰਾ ਨਹੀਂ ਹੋਇਆ।", libraryFailed: "ਭੁਗਤਾਨ ਲਾਇਬ੍ਰੇਰੀ ਲੋਡ ਨਹੀਂ ਹੋ ਸਕੀ। ਕਿਰਪਾ ਕਰਕੇ ਮੁੜ ਕੋਸ਼ਿਸ਼ ਕਰੋ।", tokenizeFailed: "ਕਾਰਡ ਦੀ ਪ੍ਰਕਿਰਿਆ ਨਹੀਂ ਹੋ ਸਕੀ। ਕਿਰਪਾ ਕਰਕੇ ਮੁੜ ਕੋਸ਼ਿਸ਼ ਕਰੋ।", formStartFailed: "ਭੁਗਤਾਨ ਫਾਰਮ ਸ਼ੁਰੂ ਨਹੀਂ ਹੋ ਸਕਿਆ।", cardProcessFailed: "ਕਾਰਡ ਦੀ ਪ੍ਰਕਿਰਿਆ ਨਹੀਂ ਹੋ ਸਕੀ।", billLabel: "ਬਿੱਲ {n}", payTimedOut: "ਭੁਗਤਾਨ ਦਾ ਸਮਾਂ ਖਤਮ ਹੋ ਗਿਆ — ਕਿਰਪਾ ਕਰਕੇ ਫਿਰ ਕੋਸ਼ਿਸ਼ ਕਰੋ। ਜੇ ਭੁਗਤਾਨ ਹੋ ਗਿਆ ਹੋਵੇ ਤਾਂ ਉਹ “ਪਹਿਲਾਂ ਭੁਗਤਾਨ ਕੀਤਾ ਗਿਆ” ਹੇਠ ਦਿਖੇਗਾ।" }
};
const LOCALES = { en: 'en-CA', fa: 'fa-IR', zh: 'zh-CN', hi: 'hi-IN', pa: 'pa-IN' };
function detectLang() {
    try { const saved = localStorage.getItem('st_lang'); if (saved && I18N[saved]) return saved; } catch { /* ignore */ }
    const nav = (navigator.language || 'en').toLowerCase();
    for (const code of Object.keys(I18N)) if (nav === code || nav.startsWith(code + '-')) return code;
    return 'en';
}
let lang = detectLang();
function t(key, vars) {
    let k = key;
    if (vars && vars.n === 1 && ((I18N[lang] && I18N[lang][key + '_1']) || I18N.en[key + '_1'])) k = key + '_1';
    let s = (I18N[lang] && I18N[lang][k]) || I18N.en[k] || k;
    if (vars) for (const [name, val] of Object.entries(vars)) s = s.split('{' + name + '}').join(String(val));
    return s;
}
function applyLang() {
    document.documentElement.lang = lang;
    document.documentElement.dir = lang === 'fa' ? 'rtl' : 'ltr';
    const sel = $('lang-select'); if (sel) sel.value = lang;
    const tb = document.querySelector('.trust-badge'); if (tb) tb.textContent = t('secureNote');
    const wd = document.querySelector('.wallet-divider span'); if (wd) wd.textContent = t('orPayWithCard');
}
applyLang();
const langSelEl = $('lang-select');
if (langSelEl) langSelEl.addEventListener('change', (e) => { lang = e.target.value; try { localStorage.setItem('st_lang', lang); } catch { /* ignore */ } applyLang(); render(true); });

// ---- Group Pay (idea 2): per-device identity + item claims ------------------
// Each phone gets a stable random device id. Claiming an item (in Group Pay
// mode) is stored server-side and shows as taken on every other phone at the
// table, so the same dish is never paid twice.
let deviceId = null;
try {
    deviceId = localStorage.getItem('st_device');
    if (!deviceId) { deviceId = uuid(); localStorage.setItem('st_device', deviceId); }
} catch { if (!deviceId) deviceId = uuid(); }
let claimsByIdx = {};        // item_index -> claim row (from the latest bill poll)
const itemFp = (it) => `${it.name}|${it.quantity}|${it.amount_cents}`;
const claimAt = (idx) => {
    if (!check || !check.items[idx]) return null;
    const c = claimsByIdx[idx];
    if (c && c.item_fingerprint === itemFp(check.items[idx])) return c;
    // FB2 round 3 (R2-H1, client half): claims are keyed by item_index,
    // but indexes are not stable — when the bill shifts, a PAID item
    // arrives at a new index whose slot holds no row (or another item's
    // row), so the index match above misses it and the settled item
    // renders as FREE — tappable, selectable, payable a second time.
    // Paid rows therefore also match by fingerprint: identical lines
    // are fungible (same name|qty|amount), so paid occurrences of a
    // fingerprint settle live occurrences of it, wherever their
    // tombstones sit. This mirrors the server's count-aware claim gate
    // in claimItem.
    //
    // FB2 round 4 (R3-H1): the round-3 cut settled the first
    // paidCount(fp) occurrences — but a tombstone that already sits on
    // a matching live line is matched by index above AND was counted
    // again as a phantom, so with the tombstone on the SECOND Soup the
    // FIRST Soup rendered settled too (the tombstone counted twice).
    // Now tombstones already placed on a matching live line are
    // subtracted first (placed), and only the remaining phantoms
    // (paidCount − placed) settle row-less occurrences — counted by an
    // ordinal that itself runs only over occurrences with no matching
    // row of their own (a line already holding a live claim keeps that
    // claim; it is not a phantom slot).
    const fp = itemFp(check.items[idx]);
    let paidCount = 0;
    let placed = 0;
    for (const k of Object.keys(claimsByIdx)) {
        const row = claimsByIdx[k];
        if (row && row.status === 'paid' && row.item_fingerprint === fp) {
            paidCount++;
            const live = check.items[row.item_index];
            if (live && itemFp(live) === fp) placed++;
        }
    }
    const phantom = paidCount - placed;
    if (phantom <= 0) return null;
    let ordinal = 0;
    for (let i = 0; i < idx; i++) {
        if (itemFp(check.items[i]) !== fp) continue;
        const own = claimsByIdx[i];
        if (own && own.item_fingerprint === fp) continue;
        ordinal++;
    }
    if (ordinal < phantom) {
        return { item_index: idx, item_fingerprint: fp, status: 'paid', mine: false, claimed_at: null };
    }
    return null;
};

// ---- state ----------------------------------------------------------------
let table = null;
let check = null;
let allChecks = [];          // FIX-B2 (FPA-05 M1): EVERY open check from the bill payload (oldest→newest)
let selectedCheckId = null;  // FIX-B2 (FPA-05 M1): the open check the guest is viewing/paying (its id ?? square_order_id)
let receipt = null;          // sticky success snapshot
let lastPayment = null;      // C3-8 (M9): THIS device's latest successful payment (receipt-shaped), kept even when the check stayed open
let receiptChoice = null;    // null | 'print' | 'email' | 'both' | 'none' — guest picks on the success screen
let receiptPrintState = null; // null | 'printing' | 'done' | 'unavailable' | 'already' | 'failed'
let receiptEmailDone = false;
let receiptEmailDraft = ''; // C3-8 (M20): the typed receipt email survives async re-renders (print status changes force them)
let loadFailed = false;
let posUnavailable = false;
let mode = 'full', people = 2, customCents = 0, items = {}, tipPct = 15;
let paying = false;
let notice = null;           // { text, kind: 'err' | 'ok', act: string | null }
let lastRenderKey = '';
let renderDeferred = false;
// QR ordering state
let orderingEnabled = false;
// v0.9.0: Starter locations have no table device — receipt printing does
// not exist there, so the Print / Print + Email options are hidden.
let printEnabled = true;
let view = 'bill';           // 'bill' | 'menu'
let menuItems = [];
let menuLoaded = false;
let cart = {};               // menuItemId -> quantity
let ordering = false;
// Review + loyalty state
let loyaltyEnabled = false;
let rated = 0;               // 0 = not rated yet
let ratingDone = false;
let ratingResult = null;     // { google_review_url } after submit
let reviewUrl = null;        // location's Google review URL, from the bill payload (v0.10.9)
let loyaltyPhone = '';
let loyaltyResult = null;    // progress after submit
let loyaltySubmitting = false;

const setNotice = (text, kind = 'err', act = null) => { notice = text ? { text, kind, act } : null; };

// ---- payment attempts (idempotency) ----------------------------------------
// ONE attempt = one idempotency key + frozen {mode, amount, tip}. It is persisted (localStorage, with an in-memory
// fallback) so a reload — or closing and reopening the tab — cannot lose an unconfirmed attempt. The key is rotated ONLY after the server confirmed that
// nothing was charged (400, 402, 409 payment_failed|payment_cancelled) or after success. It is NEVER rotated on a
// network error, timeout, 5xx, 429, unparseable response, or 409 idempotency_key_reused / payment_state_unknown /
// payment_needs_reconciliation: those may have charged the card.
const memAttempts = new Map();
const attemptStoreKey = (orderId) => 'st_attempt_' + orderId;
// H-5: the attempt lives in localStorage (with a TTL), not
// sessionStorage — closing the tab used to destroy the only copy of the
// idempotency key, so a guest whose first charge actually went through
// could reopen the page and pay again under a fresh key.
// F8-2: the TTL is 24h, matching the provider idempotency-key lifetime.
// A shorter TTL could drop an unconfirmed attempt whose key the provider
// would still honour, and the next tap would mint a fresh key.
const ATTEMPT_TTL_MS = 24 * 60 * 60 * 1000;
function loadAttempt(orderId) {
    let a = memAttempts.get(orderId) || null;
    if (!a) {
        try { a = JSON.parse(localStorage.getItem(attemptStoreKey(orderId)) || 'null'); } catch { a = null; }
    }
    if (!a) {
        // Legacy entries written by <= v0.6.9 live in sessionStorage.
        try { a = JSON.parse(sessionStorage.getItem(attemptStoreKey(orderId)) || 'null'); } catch { a = null; }
    }
    if (a && a.savedAt && Date.now() - a.savedAt > ATTEMPT_TTL_MS) { clearAttempt(orderId); return null; }
    return a && typeof a.key === 'string' ? a : null;
}
function saveAttempt(a) {
    a.savedAt = Date.now();
    memAttempts.set(a.orderId, a);
    try { localStorage.setItem(attemptStoreKey(a.orderId), JSON.stringify(a)); } catch { /* private mode: memory copy only */ }
}
function clearAttempt(orderId) {
    memAttempts.delete(orderId);
    try { localStorage.removeItem(attemptStoreKey(orderId)); } catch { /* ignore */ }
    try { sessionStorage.removeItem(attemptStoreKey(orderId)); } catch { /* ignore */ }
}
const currentAttempt = () => (check ? loadAttempt(check.square_order_id) : null);

// If the bill moved since the unconfirmed attempt, the attempt may have
// gone through (or someone else paid). F8-2: the attempt is KEPT, never
// cleared here — clearing it was the one path that could mint a fresh key
// after a possibly-landed charge. Retrying with the same key is safe:
// the server replays a finished key and blocks a mismatched one. The
// guest is pointed at "Already paid" so they can spot their own tender.
function reconcileAttempt() {
    const a = currentAttempt();
    // FB2 correction (A-I3): attempts persisted by a pre-FB2 page carry no
    // remainingBefore — an undefined basis would read as "balance changed"
    // on every poll. Only a finite stored basis can disagree with the bill.
    if (a && check && Number.isFinite(a.remainingBefore) && check.remaining_cents !== a.remainingBefore) {
        setNotice(t('billChanged'), 'err');
    }
}

// F8-2: drop expired attempt entries for checks this page is not showing.
function sweepAttempts() {
    try {
        for (let i = localStorage.length - 1; i >= 0; i--) {
            const k = localStorage.key(i);
            if (!k || !k.startsWith('st_attempt_')) continue;
            try {
                const a = JSON.parse(localStorage.getItem(k) || 'null');
                if (!a || !a.savedAt || Date.now() - a.savedAt > ATTEMPT_TTL_MS) localStorage.removeItem(k);
            } catch { localStorage.removeItem(k); }
        }
    } catch { /* private mode: nothing stored */ }
}

// ---- amounts ----------------------------------------------------------------
function payCents() {
    if (!check) return 0;
    const r = check.remaining_cents;
    if (mode === 'full') return r;
    if (mode === 'equal') return Math.min(r, Math.ceil(r / people));
    if (mode === 'custom') return Math.min(r, Math.max(0, customCents));
    // My Items: sum of checked items (each phone = one person).
    let sum = 0;
    check.items.forEach((it, idx) => { if (items[idx]) sum += it.amount_cents; });
    return Math.min(r, sum);
}
const tipCentsFor = (pay) => (tipPct === 0 ? 0 : Math.round(pay * (tipPct / 100)));

// ---- card token (per-POS provider SDK) --------------------------------------
// The backend tells us which card provider this location uses:
//   GET /api/checks/:ref/card-config -> { provider, publishableKey, extra }
// Then we tokenize with that provider's browser flow. Card data never touches
// our server: Square/Clover tokenize directly with the processor, Helcim uses
// its hosted modal (HelcimPay.js).
let cardConfigCache = {};
// F8-9: no guest fetch may hang forever — a hung /pay used to strand the
// guest on "Processing…" with polling paused. A timeout aborts into the
// same paths as a network error (for /pay: the unconfirmed outcome).
async function fetchTimeout(url, opts = {}, ms = 15000) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), ms);
    try { return await fetch(url, { ...opts, signal: ctl.signal }); }
    finally { clearTimeout(timer); }
}

async function getCardConfig(checkRef) {
    if (!cardConfigCache[checkRef]) {
        const res = await fetchTimeout(`/api/checks/${encodeURIComponent(checkRef)}/card-config?table_token=${encodeURIComponent(tableToken)}`);
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(t('cardUnavailable'));
        cardConfigCache[checkRef] = data;
    }
    return cardConfigCache[checkRef];
}

// F8-Low: a second caller used to resolve immediately when the script tag
// existed but was still loading, then fail on the missing global. Callers
// now share one in-flight load promise per URL.
const scriptLoads = new Map();
// FIX-B2 (FPA-18 M3): no payment-side await may hang forever — a stuck
// script load or SDK call used to leave `paying` true (and the bill poll
// paused) until a reload. loadScript rejects after 15s; Square CARD
// tokenize / card attach go through withTimeout at 30s. On any of these
// timeouts the payment attempt aborts through the normal attempt-failure
// handling (notice shown, `paying` reset in processPayment's finally,
// retryable). FB2 correction (A-M3): WALLET tokenize is the exception
// to the 30s bound — it waits on the user inside the native sheet. FB2
// round 3 (R2-L1): it is not boundless, though — a sheet promise that
// NEVER settles (dead SDK session, backgrounded page) would wedge
// `paying` forever with only a reload as recovery, so wallet tokenize
// carries a generous 4-minute wedge-recovery bound (see walletTokenize).
const SCRIPT_LOAD_TIMEOUT_MS = 15000;
const TOKENIZE_TIMEOUT_MS = 30000;
const WALLET_TOKENIZE_TIMEOUT_MS = 240000;
function withTimeout(promise, ms, message) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(message || t('payTimedOut'))), ms);
        Promise.resolve(promise).then(
            (v) => { clearTimeout(timer); resolve(v); },
            (e) => { clearTimeout(timer); reject(e); },
        );
    });
}
function loadScript(src) {
    if (scriptLoads.has(src)) return scriptLoads.get(src);
    const p = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = src; s.async = true;
        const timer = setTimeout(() => {
            scriptLoads.delete(src);
            try { s.remove(); } catch { /* ignore */ }
            reject(new Error(t('libraryFailed')));
        }, SCRIPT_LOAD_TIMEOUT_MS);
        s.onload = () => { clearTimeout(timer); resolve(); };
        s.onerror = () => { clearTimeout(timer); scriptLoads.delete(src); reject(new Error(t('libraryFailed'))); };
        document.head.appendChild(s);
    });
    scriptLoads.set(src, p);
    return p;
}

// Square: Web Payments SDK. One payments instance is shared by the card
// iframe and the wallet buttons (Apple Pay / Google Pay).
let squarePayments = null;
let squarePaymentsKey = '';
async function getSquarePayments(cfg) {
    // F8-Low: a missing environment used to silently select the sandbox
    // SDK. Fail loudly instead — a wrong-environment SDK must never be
    // discovered by a guest at the till.
    // C3-8 (L1): allow-list BOTH values — any other string (a typo'd
    // 'prod', a staging name) also fails loudly rather than silently
    // loading the sandbox SDK.
    if (cfg.extra?.environment !== 'production' && cfg.extra?.environment !== 'sandbox') throw new Error(t('cardUnavailable'));
    const env = cfg.extra.environment === 'production' ? '' : 'sandbox.';
    await loadScript(`https://${env}web.squarecdn.com/v1/square.js`);
    if (!window.Square) throw new Error(t('libraryFailed'));
    const key = `${cfg.publishableKey}|${cfg.extra?.locationId || ''}`;
    if (!squarePayments || squarePaymentsKey !== key) {
        squarePayments = window.Square.payments(cfg.publishableKey, cfg.extra.locationId);
        squarePaymentsKey = key;
        squareCard = null; // card iframe belongs to the previous instance
        squareAttachPromise = null;
        squareCardGeneration++; // an in-flight build from the old instance is superseded (R3-M1)
    }
    return squarePayments;
}

let squareCard = null;
let squareAttachPromise = null;
let squareAttachStartedAt = 0;
let squareCardGeneration = 0;
// C3-8 (M11): the card iframe is attached as soon as the pay footer is
// usable (see updatePayButton), NOT for the first time inside
// squareTokenize — attaching on the Pay tap tokenized a still-empty form
// and failed the guest's first attempt with a card-details error.
async function ensureSquareCard(cfg) {
    const payments = await getSquarePayments(cfg);
    if (squareCard) return squareCard;
    if (!squareAttachPromise) {
        // FB2 correction (A-L2): the create+attach operation itself is
        // kept as ONE raw promise that only the SDK's own settle can
        // resolve or reject. The 30s bound races the CALLER's view of
        // it (below), never the operation: the first cut raced the
        // operation, so a card()/attach() that completed just after its
        // timeout had its result discarded AND the retry built a SECOND
        // card onto #card-container. Now a timed-out caller leaves the
        // operation running; the next caller awaits the same promise
        // and picks up the card when it lands. Only a genuine SDK
        // rejection clears the promise so a fresh build is possible.
        //
        // FB2-A round 6 (A-R5 L1): the build's start time is the drop
        // clock (see the timeout handler below) — a fresh build starts
        // a fresh clock. (Round 4's R3-L1 fix reset a per-caller
        // timeout COUNT here; round 6 replaces the count with elapsed
        // time, which cannot be carried across builds at all.)
        //
        // FB2-A round 7 (A-R6 L2): the clock is performance.now(),
        // not Date.now() — monotonic, so an NTP slew or a manual
        // clock change can neither strand a build (backwards step)
        // nor drop one early (forward step). Only the AGE is ever
        // read, never the absolute value.
        squareAttachStartedAt = performance.now();
        // FB2 round 4 (R3-M1): every build carries a generation. The
        // R2-L2 drop (below) and a payments-instance swap bump the
        // counter, so a build that was dropped while its card() or
        // attach() was still in flight can see it is superseded when
        // it lands: it destroys its own card instead of attaching a
        // SECOND live card onto #card-container and re-pointing
        // squareCard at a form the guest is not typing in.
        const gen = ++squareCardGeneration;
        const p = (async () => {
            const card = await payments.card();
            if (gen !== squareCardGeneration) {
                try { card.destroy(); } catch { /* best effort */ }
                return null;
            }
            await card.attach('#card-container');
            if (gen !== squareCardGeneration) {
                try { card.destroy(); } catch { /* best effort */ }
                return null;
            }
            squareCard = card;
            return card;
        })();
        squareAttachPromise = p;
        // The identity check matters once R2-L2 (below) can drop a
        // promise: a dropped promise that rejects LATE must not clear
        // the replacement built in its place.
        p.catch(() => { if (!squareCard && squareAttachPromise === p) squareAttachPromise = null; });
    }
    // FIX-B2 (FPA-18 M3): the caller's wait stays bounded — a hung SDK
    // attach must not strand the guest mid-pay.
    const pending = squareAttachPromise;
    let card;
    try {
        card = await withTimeout(squareAttachPromise, TOKENIZE_TIMEOUT_MS, t('payTimedOut'));
    } catch (e) {
        // FB2 round 3 (R2-L2): the A-L2 reuse rule has a failure mode of
        // its own — a GENUINELY hung card()/attach() never settles, so
        // every retry would wait on the same dead promise and time out
        // again until a reload. A genuine SDK rejection already cleared
        // the cache above (and re-pointed squareAttachPromise), so
        // reaching here with `pending` still cached means the wait
        // timed out: drop the dead promise so the next caller rebuilds
        // from scratch — but only once the build has had its full
        // budget of REAL time.
        //
        // FB2-A round 6 (A-R5 L1): the drop used to count caller
        // timeouts (two strikes and out). Callers are not the clock:
        // two guests whose bounded waits OVERLAP (the pay footer's
        // pre-attach plus a Pay tap, a double-tap) burn both strikes
        // inside ~one wait of elapsed time, dropping a slow-but-alive
        // build at 30-40s of its 60s budget. The budget is now
        // elapsed: the build is dropped only once it has been in
        // flight for its full elapsed budget since IT started (two
        // caller bounds in this round; round 7 below trims the
        // deadline to 1.9), whoever was waiting. A single caller's
        // timeout still just rethrows — the caller stays bounded, the
        // build keeps its remaining time, and the next caller
        // re-awaits the same promise (A-L2).
        //
        // FB2-A round 7 (A-R6 L2): the deadline is 1.9 bounds, not
        // exactly 2. Sequential callers reach the 2x point at an age
        // of EXACTLY 2 x the bound — zero margin: the drop depended
        // on a timer never reading 1ms short of the wall clock, and
        // one short read left a hung build live for the caller who
        // should have dropped it. 1.9x keeps the deadline safely
        // above one bound (a single timeout can never drop) and
        // above the age at which two CONCURRENT waiters time out
        // together (~1 bound), while giving the sequential second
        // timeout ~0.1 bound of slack (57s of the 60s production
        // budget; 114ms of the 120ms test budget).
        if (!squareCard && squareAttachPromise === pending
            && performance.now() - squareAttachStartedAt >= TOKENIZE_TIMEOUT_MS * 1.9) {
            squareAttachPromise = null;
            // Invalidate the dropped build (R3-M1): it is still running
            // and must destroy its card when it lands, never attach it.
            squareCardGeneration++;
        }
        throw e;
    }
    if (!card) {
        // This build was superseded mid-flight and destroyed its own
        // card (R3-M1), resolving null. Its bounded callers timed out
        // long ago, but a caller whose wait overlapped the drop can
        // land here — fall through to the live build rather than
        // handing back a destroyed card.
        return ensureSquareCard(cfg);
    }
    return card;
}
async function squareTokenize(cfg) {
    const card = await ensureSquareCard(cfg);
    const r = await withTimeout(card.tokenize(), TOKENIZE_TIMEOUT_MS, t('payTimedOut'));
    if (r.status !== 'OK') throw new Error(r.errors?.[0]?.message || t('checkCardDetails'));
    return r.token; // "cnon:..."
}

// ---- wallets (Apple Pay / Google Pay, Square locations only) -----------------
// The wallet sheet charges the SAME frozen amount as the card flow (current
// split + tip, or the stored attempt on a retry). Tokenize returns a Square
// cnon: token, which the pay endpoint already accepts; payment_method tells
// the backend (and staff) how the guest paid. Availability is decided by the
// SDK at attach() time: Apple Pay needs Safari + a Wallet card + the domain
// registered with Square; Google Pay needs a supported browser/device. When
// neither attaches, the area stays hidden and card payment is unaffected.
let walletState = { key: '', apple: null, google: null, busy: false, pendingKey: '', timer: null };

function effectiveTotalCents() {
    const a = currentAttempt();
    if (a) return a.amount + a.tip;
    const p = payCents();
    return p + tipCentsFor(p);
}

function walletKey() {
    return `${check.square_order_id}|${effectiveTotalCents()}|${check.currency || 'CAD'}`;
}

async function setupWallets() {
    const area = $('wallet-area');
    if (!area) return;
    if (!check || receipt || check.remaining_cents <= 0) { area.style.display = 'none'; return; }
    const a = currentAttempt();
    if (a && a.blocked) { area.style.display = 'none'; return; }
    const key = walletKey();
    if (walletState.key === key || walletState.busy) return;
    // C3-8 (M13): rebuilds are debounced — every custom-amount keystroke
    // used to destroy and rebuild both SDK wallet objects. The first
    // build (no key yet) still happens immediately.
    if (walletState.key) {
        walletState.pendingKey = key;
        if (!walletState.timer) {
            walletState.timer = setTimeout(() => {
                walletState.timer = null;
                const k = walletState.pendingKey;
                walletState.pendingKey = '';
                // FPA-18 H1: the timer calls the BUILD directly.
                // Re-entering setupWallets() here looped through this
                // debounce branch forever — walletState.key is only
                // ever assigned inside the build — so the sheet stayed
                // at the first total and every wallet tap got
                // "tap again" until a reload.
                if (k && k !== walletState.key) buildWallets();
            }, 600);
        }
        return;
    }
    // FIX-B1 L1: return the build so callers that await setupWallets
    // actually await the wallet build (and its rejections surface).
    return buildWallets();
}

// The build itself (FPA-18 H1: split out of setupWallets so the debounce
// timer and the F8-4 re-check below can call it directly instead of
// re-entering the debounce). Only this function assigns walletState.key.
async function buildWallets() {
    const area = $('wallet-area');
    if (!area || walletState.busy) return;
    if (!check || receipt || check.remaining_cents <= 0) { area.style.display = 'none'; return; }
    const a = currentAttempt();
    if (a && a.blocked) { area.style.display = 'none'; return; }
    const total = effectiveTotalCents();
    const key = walletKey();
    if (walletState.key === key) return;
    walletState.busy = true;
    try {
        const cfg = await getCardConfig(check.square_order_id);
        if (cfg.provider !== 'square') { walletState.key = key; area.style.display = 'none'; return; }
        const payments = await getSquarePayments(cfg);
        for (const kind of ['apple', 'google']) {
            if (walletState[kind]) { try { await walletState[kind].destroy(); } catch { /* ignore */ } walletState[kind] = null; }
        }
        $('apple-pay-button').innerHTML = '';
        $('google-pay-button').innerHTML = '';
        const paymentRequest = payments.paymentRequest({
            // C3-8 (M7): the wallet country follows the CHECK's currency
            // (which inherits the location's currency) — 'CA' used to be
            // hardcoded even for a USD location.
            countryCode: ({ CAD: 'CA', USD: 'US', GBP: 'GB', AUD: 'AU', NZD: 'NZ', EUR: 'IE', JPY: 'JP' })[check.currency || 'CAD'] || 'CA',
            currencyCode: check.currency || 'CAD',
            total: { amount: (total / 100).toFixed(2), label: 'Total' },
        });
        let shown = 0;
        try {
            walletState.apple = await payments.applePay(paymentRequest);
            await walletState.apple.attach('#apple-pay-button');
            shown++;
        } catch { walletState.apple = null; $('apple-pay-button').innerHTML = ''; }
        try {
            walletState.google = await payments.googlePay(paymentRequest);
            await walletState.google.attach('#google-pay-button');
            shown++;
        } catch { walletState.google = null; $('google-pay-button').innerHTML = ''; }
        area.style.display = shown > 0 ? 'flex' : 'none';
        walletState.key = key;
    } catch {
        // SDK failed to load etc.: stay on card-only; a total change retries.
        walletState.key = key;
        area.style.display = 'none';
    } finally {
        walletState.busy = false;
        syncFooterPadding();
        // F8-4: a total change that arrived WHILE this setup was running
        // was dropped by the busy guard. Re-check once: if the payable
        // total no longer matches the sheet just built, rebuild so the
        // sheet total can never diverge from the tap-time charge.
        // FPA-18 H1: the re-check calls the build directly, not the
        // debounce (which would just re-arm the timer).
        if (check && !receipt && check.remaining_cents > 0) {
            const nowKey = walletKey();
            if (walletState.key && walletState.key !== nowKey) buildWallets();
        }
    }
}

async function walletTokenize(kind) {
    const w = kind === 'apple' ? walletState.apple : walletState.google;
    if (!w) throw new Error(t('walletUnavailable'));
    // FB2 correction (A-M3): wallet tokenize is NOT on the 30s bound.
    // The native Apple/Google Pay sheet waits on the USER (Face ID /
    // fingerprint / sheet review) — a 30s client timeout fired while
    // the sheet was still open, reset `paying`, and discarded the nonce
    // the guest produced when they finally authorized. The sheet has
    // its own cancel/dismiss path, which settles the promise; only the
    // CARD form's tokenize (no user wait) keeps the 30s bound.
    // FB2 round 3 (R2-L1): a generous 4-minute safety bound still
    // applies. The A-M3 reasoning assumed the sheet's cancel path
    // always settles the promise — that is SDK behaviour, not a
    // guarantee: a dead SDK session can leave the promise unsettled
    // forever, and then `paying` never resets, the bill poll stays
    // paused and the check switcher stays disabled until a reload.
    // Abandoning the wait at 4 minutes is safe: tokenize alone never
    // charges — a charge happens only when a nonce is POSTed to /pay —
    // so a nonce produced after the bound is simply never used, and
    // the guest can retry (or pay by card) instead of reloading.
    const r = await withTimeout(w.tokenize(), WALLET_TOKENIZE_TIMEOUT_MS, t('payTimedOut'));
    if (r.status !== 'OK') throw new Error(r.errors?.[0]?.message || t('walletIncomplete'));
    return r.token; // "cnon:..."
}

// Clover: card details go DIRECTLY from the browser to Clover's token endpoint
// (apikey = Ecommerce public token). Our server never sees the PAN.
function cloverCardForm() {
    return new Promise((resolve, reject) => {
        const c = $('card-container');
        c.innerHTML = `
            <div style="display:grid;gap:8px">
                <input id="cc-num" dir="ltr" inputmode="numeric" placeholder="${t('cardNumber')}" autocomplete="cc-number"
                    style="padding:10px;border:1px solid var(--border);border-radius:8px;font-size:16px">
                <div style="display:flex;gap:8px">
                    <input id="cc-exp" dir="ltr" placeholder="MM / YY" autocomplete="cc-exp"
                        style="flex:1;padding:10px;border:1px solid var(--border);border-radius:8px;font-size:16px">
                    <input id="cc-cvv" dir="ltr" inputmode="numeric" placeholder="CVV" autocomplete="cc-csc"
                        style="flex:1;padding:10px;border:1px solid var(--border);border-radius:8px;font-size:16px">
                </div>
                <button id="cc-tokenize" class="btn-primary">${t('payWord')}</button>
                <button id="cc-cancel" class="btn-primary" style="background:var(--text-muted);">${t('cancelWord')}</button>
            </div>`;
        // F8-8: a guest who hesitates must be able to back out — without a
        // cancel path this promise never settled and the page stayed in
        // the paying state until reload.
        $('cc-cancel').onclick = () => { c.innerHTML = ''; reject(new Error(t('cancelWord'))); };
        $('cc-tokenize').onclick = () => {
            const num = normalizeDigits($('cc-num').value).replace(/\D/g, '');
            const exp = normalizeDigits($('cc-exp').value).replace(/\D/g, '');
            const cvv = normalizeDigits($('cc-cvv').value).replace(/\D/g, '');
            if (num.length < 13 || exp.length !== 4 || cvv.length < 3) {
                // C3-8 (M12): a settled promise used to leave this form in
                // the DOM with a Pay button that did nothing — the guest
                // re-tapped a dead form. Clear it on EVERY settle; the
                // next attempt builds a fresh form.
                c.innerHTML = '';
                reject(new Error(t('checkCardDetails'))); return;
            }
            resolve({
                number: num,
                exp_month: exp.slice(0, 2),
                exp_year: '20' + exp.slice(2),
                cvv,
            });
        };
    });
}
async function cloverTokenize(cfg) {
    // F8-7: the token host comes from card-config (our server). Refuse
    // anything that is not a Clover host before posting card data to it.
    let tokenUrl;
    try {
        tokenUrl = new URL(cfg.extra.tokenHost);
        if (tokenUrl.protocol !== 'https:' || !/(^|\.)clover\.com$/.test(tokenUrl.hostname)) throw new Error('bad host');
    } catch { throw new Error(t('cardUnavailable')); }
    const card = await cloverCardForm();
    // C3-8 (M12): the PAN fields leave the DOM the moment the form
    // settles — they used to sit in #card-container after a success.
    $('card-container').innerHTML = '';
    const res = await fetchTimeout(`${tokenUrl.origin}${tokenUrl.pathname.replace(/\/$/, '')}/v1/tokens`, {
        method: 'POST',
        headers: { 'apikey': cfg.publishableKey, 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({ card }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.id) throw new Error(t('tokenizeFailed'));
    return data.id; // "clv_..."
}

// Helcim: hosted modal (HelcimPay.js). The checkoutToken comes from our backend
// (it initialized the session). The modal returns a cardToken.
async function helcimTokenize(cfg) {
    // F8-7: the script URL comes from card-config (our server) and the
    // trusted message origin is derived from it — refuse anything that
    // is not a Helcim host so a poisoned config cannot move both.
    try {
        const u = new URL(cfg.extra.helcimPayJs);
        if (u.protocol !== 'https:' || !/(^|\.)helcim\.(app|com)$/.test(u.hostname)) throw new Error('bad host');
    } catch { throw new Error(t('cardUnavailable')); }
    await loadScript(cfg.extra.helcimPayJs);
    try {
        return await new Promise((resolve, reject) => {
            // H-6: only accept messages from the HelcimPay iframe's own
            // origin (derived from the script URL our server handed us).
            // Without this, any frame/window could post a forged SUCCESS
            // message carrying an attacker-chosen card token.
            let expectedOrigin = '';
            try { expectedOrigin = new URL(cfg.extra.helcimPayJs).origin; } catch { expectedOrigin = 'https://secure.helcim.app'; }
            // C3-8 (L11): if the modal is closed without ANY event, this
            // promise used to never settle — `paying` stayed true and the
            // bill poll stayed paused until a reload. A timeout settles
            // it as a cancellation; no charge was attempted.
            let timer = null;
            const cleanup = () => {
                if (timer) { clearTimeout(timer); timer = null; }
                window.removeEventListener('message', onMsg);
                // F8-8: never leave a Helcim iframe stacked in the page.
                try { window.removeHelcimPayIframe?.(); } catch { /* ignore */ }
            };
            timer = setTimeout(() => { cleanup(); reject(new Error(t('paymentCancelled'))); }, 180000);
            const onMsg = (ev) => {
                if (ev.origin !== expectedOrigin) return;
                let msg = null;
                try { msg = typeof ev.data === 'string' ? JSON.parse(ev.data) : ev.data; } catch { return; }
                if (!msg || msg.eventName !== `helcim-pay-js-${cfg.publishableKey}`) return;
                cleanup();
                if (msg.eventStatus === 'SUCCESS' && msg.eventMessage) {
                    try {
                        const payload = JSON.parse(msg.eventMessage);
                        // verify mode returns the cardToken in data.cardToken
                        const token = payload?.data?.cardToken || payload?.cardToken;
                        if (token) return resolve(token);
                    } catch { /* fall through */ }
                }
                reject(new Error(msg.eventStatus === 'ABORTED' ? t('paymentCancelled') : t('cardProcessFailed')));
            };
            window.addEventListener('message', onMsg);
            try { window.appendHelcimPayIframe(cfg.publishableKey); }
            catch (e) { cleanup(); reject(new Error(t('formStartFailed'))); }
        });
    } finally {
        // F8-8/F3-9: a Helcim checkout session may be single-use — the
        // caller (getCardToken) drops the cached card config after every
        // Helcim attempt so a retry always fetches a fresh checkoutToken.
    }
}

async function getCardToken(checkRef) {
    const cfg = await getCardConfig(checkRef);
    if (cfg.provider === 'square') return squareTokenize(cfg);
    if (cfg.provider === 'clover') return cloverTokenize(cfg);
    if (cfg.provider === 'helcim') {
        try { return await helcimTokenize(cfg); }
        finally { delete cardConfigCache[checkRef]; }
    }
    throw new Error(t('cardUnavailable'));
}

// ---- data -------------------------------------------------------------------
// FIX-B2 (FPA-05 M1): the bill API returns ALL open checks (data.checks,
// oldest→newest) plus data.check (the newest). The guest page used to
// read only data.check, so earlier open checks were never rendered or
// payable. The page now keeps the full list and a SELECTED check: every
// pay/order/claim flow acts on `check`, which is always the selected
// one. Selection defaults to the newest (the old behaviour) and is
// preserved across polls while that check stays open.
const checkKeyOf = (c) => (c ? (c.id ?? c.square_order_id ?? null) : null);
function applyCheckClaims(c) {
    claimsByIdx = {};
    if (c && Array.isArray(c.item_claims)) {
        for (const cl of c.item_claims) claimsByIdx[cl.item_index] = cl;
    }
    // My selection mirrors my server-side claims (Group Pay).
    // FB2 correction (A-H2): a 'paid' claim row is SETTLED — it must
    // never enter the selection, not even when it is mine. Selecting it
    // would sum an already-paid item into payCents() and charge it a
    // second time; paid rows render as settled instead (see the items
    // render). Only live 'claimed' rows mirror into the selection.
    items = {};
    if (c && Array.isArray(c.items)) c.items.forEach((it, idx) => { const cl = claimAt(idx); if (cl && cl.mine && cl.status !== 'paid') items[idx] = true; });
}
function selectCheckByKey(key) {
    // FB2 correction (A-M4): the switcher is inert while a payment or an
    // order send is in flight — swapping the displayed check mid-flight
    // would swap it under the in-flight processPayment/submitOrder
    // (which act on the selected check). The tabs also render disabled
    // in those states (renderCheckSwitcher).
    if (paying || ordering) return false;
    const found = allChecks.find((c) => checkKeyOf(c) === key);
    if (!found) return false;
    selectedCheckId = key;
    check = found;
    customCents = 0; // a custom amount typed against another check must not carry over
    applyCheckClaims(found);
    setNotice(null);
    reconcileAttempt(); // the newly shown check may carry its own unconfirmed attempt
    render(true);
    return true;
}
function renderCheckSwitcher() {
    if (!Array.isArray(allChecks) || allChecks.length < 2) return '';
    // FB2 correction (A-M4): tabs render disabled while paying/ordering
    // (selectCheckByKey also ignores the click in those states).
    const dis = (paying || ordering) ? ' disabled' : '';
    return `<div class="split-tabs" style="margin-bottom:12px;" role="tablist">${allChecks.map((c, i) => `<button class="split-tab ${checkKeyOf(c) === selectedCheckId ? 'active' : ''}" data-action="check" data-v="${esc(checkKeyOf(c))}"${dis}>${t('billLabel', { n: i + 1 })} · ${formatMoney(c.total_cents, c.currency)}</button>`).join('')}</div>`;
}

// F8-12: overlapping bill fetches (poll + visibilitychange + claim +
// post-pay) had no ordering — a slow older response could overwrite a
// newer one. Only the latest fetch may apply its result.
let billFetchSeq = 0;
async function fetchBill() {
    if (receipt || !tableToken) return;
    if (paying) return; // F8-3: never swap the bill out from under an in-flight payment
    const seq = ++billFetchSeq;
    try {
        const res = await fetchTimeout(`/api/t/${encodeURIComponent(tableToken)}?device_id=${encodeURIComponent(deviceId)}`);
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(t('couldNotLoad'));
        if (seq !== billFetchSeq) return; // a newer fetch already won
        table = data.table; loadFailed = false; posUnavailable = !!data.pos_unavailable;
        // FIX-B2 (FPA-05 M1): keep every open check; display the
        // guest's selected one while it stays open, else the newest
        // (data.check — the pre-FB2 behaviour).
        allChecks = Array.isArray(data.checks) && data.checks.length ? data.checks : (data.check ? [data.check] : []);
        check = (selectedCheckId && allChecks.find((c) => checkKeyOf(c) === selectedCheckId)) || data.check || allChecks[allChecks.length - 1] || null;
        selectedCheckId = checkKeyOf(check);
        applyCheckClaims(check);
        orderingEnabled = !!data.ordering_enabled;
        reviewUrl = data.google_review_url || null; // v0.10.9 (M8): offered to every guest alike
        loyaltyEnabled = !!data.loyalty_enabled;
        // C3-8 (M15): fail CLOSED. A missing capabilities block used to
        // show Print anyway; the server gates Starter printing itself
        // (receipt-print route), and this matches it.
        printEnabled = !!data.capabilities && data.capabilities.print === true;
        reconcileAttempt();
    } catch (err) {
        if (!table) loadFailed = true; // keep showing the last good bill on transient errors
    }
    render();
}

// ---- Review capture (one tap, no login) ---------------------------------------
// F8-10: a failed feedback post used to be shown as success (res.ok was
// never checked) — the restaurant silently lost the low-rating alert the
// feature exists for. Failure now keeps the form open with a retry notice.
let ratingSubmitting = false;
async function submitRating(stars, comment = null) {
    if (ratingSubmitting || ratingDone) return;
    ratingSubmitting = true;
    rated = stars;
    try {
        const res = await fetchTimeout(`/api/t/${encodeURIComponent(tableToken)}/feedback`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ rating: stars, comment }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'feedback failed');
        ratingResult = { google_review_url: data.google_review_url || null };
        ratingDone = true;
        setNotice(null);
    } catch {
        setNotice(t('ratingFailed'));
    } finally {
        ratingSubmitting = false;
        render(true);
    }
}

// v0.10.9 (C3-9 M8 — Erfan's review-flow decision, 2026-11-11): the Google
// review option is offered to EVERY guest with equal prominence — before
// rating, after a rating of ANY value, and to guests who never rate. The
// star rating is private feedback + internal metrics (and the Service
// Recovery trigger) only; it never gates, hides, delays, reorders or
// de-emphasizes the Google option. (Research verdict: the old 4-5★-only
// link was review gating — selective solicitation, banned by Google.)
function googleReviewBlock() {
    // C3-8 (M14): the server validates this URL at write time (https +
    // Google-host allow-list, staff settings) — the client ALSO only
    // renders an https: link, so a legacy/poisoned value can never become
    // a javascript: anchor. esc() alone stops breakout, not the scheme.
    let safeReviewUrl = null;
    try { if (new URL(ratingResult?.google_review_url).protocol === 'https:') safeReviewUrl = ratingResult.google_review_url; } catch { safeReviewUrl = null; }
    if (!safeReviewUrl && reviewUrl) {
        try { if (new URL(reviewUrl).protocol === 'https:') safeReviewUrl = reviewUrl; } catch { /* keep null */ }
    }
    if (!safeReviewUrl) return '';
    return `<p style="font-size:0.9rem;color:var(--text-muted);margin:12px 0;">${t('googleReviewHelp')}</p>
    <a href="${esc(safeReviewUrl)}" target="_blank" rel="noopener noreferrer" class="btn-primary" style="text-decoration:none;">${t('leaveGoogleReview')}</a>`;
}

function renderRating() {
    if (ratingDone) {
        const thanks = rated >= 4
            ? `<h2>${t('thanksExcl')}</h2><p style="font-size:0.9rem;color:var(--text-muted);">${t('gladLoved')}</p>`
            : `<h2>${t('thanksFeedback')}</h2><p style="font-size:0.9rem;color:var(--text-muted);">${t('wellWork')}</p>`;
        // The Google block closes the card for EVERY rating alike — a
        // 1-star guest sees the identical block a 5-star guest sees.
        return `<div class="card" style="text-align:center;">${thanks}${googleReviewBlock()}</div>`;
    }
    return `<div class="card" style="text-align:center;">
        <h2>${t('howWasIt')}</h2>
        <div class="star-rating" style="font-size:2.2rem;">
            ${[1, 2, 3, 4, 5].map((s) => `<button type="button" data-action="rate" data-v="${s}" aria-label="${s} / 5" style="background:none;border:none;padding:0;font-size:inherit;cursor:pointer;${s <= rated ? '' : 'opacity:0.35;'}">⭐</button>`).join('')}
        </div>
        ${rated > 0 && rated < 4 ? `<textarea id="rating-comment" placeholder="${t('commentPlaceholder')}" style="margin-top:8px;"></textarea>
        <button class="btn-primary" data-action="rate-submit" style="margin-top:8px;">${t('sendFeedback')}</button>` : ''}
        ${googleReviewBlock()}
    </div>`;
}

// ---- Loyalty (phone only, no login) --------------------------------------------
async function submitLoyalty() {
    const phone = normalizeDigits(loyaltyPhone).replace(/\D/g, '');
    if (phone.length < 7 || phone.length > 15) { setNotice(t('validPhone')); render(true); return; }
    loyaltySubmitting = true; setNotice(null); render(true);
    try {
        const res = await fetchTimeout(`/api/t/${encodeURIComponent(tableToken)}/loyalty`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ phone, payment_id: ownPaymentId() }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t('joinFailed'));
        loyaltyResult = data;
    } catch {
        // C3-8 (M22): never surface the server's raw error string to the
        // guest — the notice is the localized fallback.
        setNotice(t('joinFailed'));
    } finally {
        loyaltySubmitting = false; render(true);
    }
}

function renderLoyalty() {
    if (!loyaltyEnabled) return '';
    // FPA-18 H2: the loyalty endpoint binds the visit to a payment_id —
    // with no payment of our own on this check there is nothing to
    // bind, so the join form is hidden (a result already earned in
    // this session still shows).
    if (!loyaltyResult && !ownPaymentId()) return '';
    if (loyaltyResult) {
        const r = loyaltyResult;
        if (r.reward_earned) {
            return `<div class="card" style="text-align:center;border:2px solid var(--gold);">
                <h2>${t('rewardUnlocked')}</h2>
                <p style="font-size:1.1rem;font-weight:700;">${esc(r.reward_text)}</p>
                <p style="font-size:0.85rem;color:var(--text-muted);">${t('showServer')}</p>
            </div>`;
        }
        return `<div class="card" style="text-align:center;">
            <h2>${t('loyaltyTitle')}</h2>
            <p style="font-size:0.9rem;color:var(--text-muted);">${t('moreVisits', { n: r.visits_remaining ?? '', reward: esc(r.reward_text) })}</p>
            <div style="background:var(--border);border-radius:8px;height:8px;margin-top:8px;overflow:hidden;">
                <div style="background:var(--gold);height:100%;width:${Math.round(((r.visits || 0) / Math.max(1, r.visits_required || 1)) * 100)}%;"></div>
            </div>
        </div>`;
    }
    return `<div class="card" style="text-align:center;">
        <h2>${t('joinLoyalty')}</h2>
        <p style="font-size:0.85rem;color:var(--text-muted);margin-bottom:10px;">${t('loyaltyHelp')}</p>
        <input id="loyalty-phone" dir="ltr" type="tel" inputmode="tel" placeholder="${t('phonePlaceholder')}"
            value="${esc(loyaltyPhone)}"
            style="width:100%;padding:12px;border:1px solid var(--border);border-radius:10px;font-size:1rem;margin-bottom:10px;">
        <button class="btn-primary" data-action="loyalty" ${loyaltySubmitting ? 'disabled' : ''}>${loyaltySubmitting ? t('joining') : t('countMyVisit')}</button>
    </div>`;
}

// ---- QR ordering ------------------------------------------------------------
async function loadMenu() {
    if (menuLoaded || !tableToken) return;
    try {
        const res = await fetchTimeout(`/api/t/${encodeURIComponent(tableToken)}/menu`);
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t('loadMenuFailed'));
        menuItems = data.items || [];
        menuLoaded = true;
    } catch {
        setNotice(t('loadMenuFailed'));
    }
    render(true);
}

function cartCount() { return Object.values(cart).reduce((a, b) => a + b, 0); }
function cartTotal() {
    const byId = Object.fromEntries(menuItems.map((m) => [m.id, m]));
    return Object.entries(cart).reduce((sum, [id, qty]) => sum + (byId[id]?.priceCents || 0) * qty, 0);
}
function menuCurrency() { return menuItems[0]?.currency || check?.currency || 'CAD'; }

// F8-6: the order idempotency key lives in localStorage (2h TTL, all
// access guarded) bound to the cart contents, and is dropped ONLY on a
// definitive 4xx or success. The old code dropped it on any non-409
// failure (a 502/504 after the kitchen got the order minted a fresh key
// and a duplicate order) and kept it in sessionStorage, which a closed
// tab destroyed.
// FPA-18 H3: the record is now an unresolved-BATCH record — it carries
// the batch's items, not just a signature-bound key in a single slot.
// The old slot was OVERWRITTEN whenever the cart changed, abandoning a
// batch whose send had an unknown outcome: the enlarged cart went out
// under a fresh key and, if the first send had landed, the shared
// items were ordered (and billed) twice. A stored batch is now never
// replaced: on the next submit it is re-sent under its ORIGINAL key
// first (the server replays or resumes it), its items come out of the
// cart once it lands, and only the remainder goes out under a new key.
// FIX-B1 M1: the TTL was 24h — long enough for the same phone to come
// back for ANOTHER sitting and replay (or have subtracted) a stranger's
// items. FIX-B1 R2 (N-M1): cut to 2h. A stored record drops ONLY on a
// definitive outcome or on this TTL expiring (standing law) — the
// round-1 check-absence drop is gone (see loadOrderBatch), so the
// multiset subset gate in submitOrder plus this TTL are what bound
// the cross-sitting exposure.
const ORDER_KEY_TTL_MS = 2 * 60 * 60 * 1000;
// FIX-B1 M2: after this many unknown outcomes for the SAME stored
// batch, submitOrder stops answering with the generic failure and
// tells the guest the order may already be with the kitchen.
const ORDER_UNKNOWN_LIMIT = 3;
let memOrderBatch = null; // { key, items, ts, checkId, unknowns, migrated? } — fallback when storage is unavailable
function cartSig() {
    return Object.entries(cart).sort().map(([id, q]) => `${id}x${q}`).join(',');
}
function batchSig(items) {
    const byId = {};
    for (const it of items || []) byId[it.menu_item_id] = (byId[it.menu_item_id] || 0) + it.quantity;
    return Object.entries(byId).sort().map(([id, q]) => `${id}x${q}`).join(',');
}
function sigItems(sig) {
    // Legacy F8-6 records stored only the cart signature; the batch's
    // items are recoverable from it ("<id>x<qty>" pairs).
    const items = [];
    for (const part of String(sig || '').split(',')) {
        const m = /^(.*)x(\d+)$/.exec(part);
        if (m) items.push({ menu_item_id: m[1], quantity: Number(m[2]) });
    }
    return items;
}
function loadOrderBatch() {
    let rec = memOrderBatch;
    if (!rec) { try { rec = JSON.parse(localStorage.getItem('st_order_batch_' + tableToken) || 'null'); } catch { rec = null; } }
    if (!rec) {
        // Migrate a legacy single-key record (the pre-FPA-18 H3 shape).
        // FIX-B1 R2 (L2): migrated records are FLAGGED — their items
        // were rebuilt from the stored signature in sorted order, so
        // isDefinitiveForBatch treats a 400 on their re-send as
        // unknown, not as a refusal.
        try {
            const legacy = JSON.parse(localStorage.getItem('st_order_key_' + tableToken) || 'null');
            if (legacy && typeof legacy.key === 'string') rec = { key: legacy.key, items: sigItems(legacy.sig), ts: legacy.ts || 0, migrated: true };
        } catch { rec = null; }
    }
    if (rec && typeof rec.key === 'string' && Array.isArray(rec.items) && rec.items.length && Date.now() - (rec.ts || 0) < ORDER_KEY_TTL_MS) {
        // FIX-B1 R2 (N-M1): NO check-absence drop. Round 1 dropped the
        // record when its bound check vanished from the payload's
        // open-checks list — but a landed send is exactly what creates
        // the newer check that displaces the bound one (and a fully
        // paid bound check closes), so the drop discarded records
        // whose orders HAD landed and reopened the FPA-18 H3
        // duplicate. Standing law: a stored record drops ONLY on a
        // definitive outcome or TTL expiry. The record's checkId is
        // a diagnostic field only — nothing drops on it.
        memOrderBatch = rec;
        return rec;
    }
    return null;
}
function batchInCart(items) {
    // FIX-B1 M1: multiset subset — every stored item is still in the
    // cart at at least the stored quantity. Only then is re-sending
    // the stored batch under its original key guaranteed to match
    // what the guest is currently asking for.
    const wanted = {};
    for (const it of items || []) wanted[it.menu_item_id] = (wanted[it.menu_item_id] || 0) + it.quantity;
    return Object.entries(wanted).every(([id, q]) => (cart[id] || 0) >= q);
}
function noteUnknownOutcome(batch) {
    // FIX-B1 M2: count unresolved outcomes against the stored batch
    // (persisted, so the count survives reloads) — submitOrder uses
    // it to switch from the generic failure to the dedicated
    // "may already be with the kitchen" notice.
    batch.unknowns = (batch.unknowns || 0) + 1;
    saveOrderBatch(batch);
    return batch.unknowns;
}
function saveOrderBatch(rec) {
    memOrderBatch = rec;
    try { localStorage.setItem('st_order_batch_' + tableToken, JSON.stringify(rec)); } catch { /* memory only */ }
}
function dropOrderBatch() {
    memOrderBatch = null;
    try { localStorage.removeItem('st_order_batch_' + tableToken); } catch { /* ignore */ }
    try { localStorage.removeItem('st_order_key_' + tableToken); } catch { /* ignore */ }
    try { sessionStorage.removeItem('st_order_key_' + tableToken); } catch { /* ignore */ }
}
function clearOrderBatch() {
    // FIX-B1 R2 (N-M2): the ONLY guest-side exit from the
    // ask-your-server state besides a definitive outcome or TTL
    // expiry. The guest's server has confirmed the kitchen's state
    // and the guest taps the notice's clear control — only that
    // explicit tap may drop an unresolved record here, so the
    // current cart can then be ordered fresh. Never automatic.
    // FIX-B1 R3 (L1): the gate is re-checked AT TAP TIME. The
    // dead-end notice stays on screen while the guest keeps editing
    // the cart; if they have since re-added the stored items, the
    // tap must REFUSE — dropping the record then would let the next
    // Send order those items fresh, a duplicate if the batch had
    // landed. Keep the record and re-render the dead-end notice.
    // Only a stored batch that is NOT in the cart may be cleared.
    const stored = loadOrderBatch();
    if (stored && batchInCart(stored.items)) {
        setNotice(t('orderAskServer'), 'err', 'clear-order-batch');
        render(true);
        return;
    }
    dropOrderBatch();
    setNotice(null);
    render(true);
}
function cartItems() {
    return Object.entries(cart).map(([id, quantity]) => ({ menu_item_id: id, quantity }));
}
function subtractFromCart(items) {
    for (const it of items) {
        const left = (cart[it.menu_item_id] || 0) - it.quantity;
        if (left > 0) cart[it.menu_item_id] = left; else delete cart[it.menu_item_id];
    }
}
async function postOrder(items, key) {
    const res = await fetchTimeout(`/api/t/${encodeURIComponent(tableToken)}/order`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items, idempotency_key: key }),
    });
    const data = await res.json().catch(() => ({}));
    return { res, data };
}
// Definitive refusals: the order was rejected and will never land
// under this key. Standing rule (FIX-B1 M2): a 4xx that is not
// 408/429 — plus ONE server-specific exception. On
// POST /api/t/:token/order a 409 means "this order is already being
// processed" (src/routes/customer.ts: a fresh in-flight reservation
// owned by a concurrent attempt, resumable under the same key once
// it settles), so a 409 here is NOT a refusal — the order may still
// land. 5xx and network errors are never definitive either.
function isDefinitiveOrderStatus(status) {
    return status >= 400 && status < 500 && status !== 408 && status !== 429 && status !== 409;
}
// FIX-B1 R2 (L2): definitiveness is judged per batch. A
// legacy-migrated record's items were rebuilt from the stored
// signature in sorted order (sigItems), so the server can answer its
// re-send with a 400 (cart_hash mismatch against the ORIGINAL body)
// even when the batch did land — for migrated records only, a 400 is
// an unknown outcome, never a refusal.
function isDefinitiveForBatch(status, batch) {
    if (batch && batch.migrated && status === 400) return false;
    return isDefinitiveOrderStatus(status);
}
// Re-send an unresolved batch under its original key and learn its
// fate: 'landed' (it is — or already was — with the kitchen),
// 'refused' (definitive 4xx), or 'unknown' (still unresolved: the
// caller must not send anything else yet).
async function resolveOrderBatch(batch) {
    let out;
    try { out = await postOrder(batch.items, batch.key); } catch { return { fate: 'unknown', data: {} }; }
    if (out.res.ok) {
        dropOrderBatch();
        if (out.data.check) check = out.data.check;
        return { fate: 'landed', data: out.data };
    }
    if (isDefinitiveForBatch(out.res.status, batch)) { dropOrderBatch(); return { fate: 'refused', data: out.data }; }
    return { fate: 'unknown', data: out.data };
}

// FIX-B2 (FPA-05 M1): a landed order's response check becomes the
// displayed (selected) check, and the open-check list learns about it
// at once instead of waiting for the next poll. The selection globals
// live outside this section, so they are touched defensively — nothing
// here may disturb the batch invariants above.
function adoptOrderedCheck(c) {
    if (!c) return;
    check = c;
    // FB2 round 3 (R2-I1): the selection bookkeeping runs FIRST and in
    // its OWN try. It used to run after applyCheckClaims inside one
    // shared try, so a throw in the claims rebuild silently skipped
    // selectedCheckId/allChecks too — and the next poll then reverted
    // the display to the previously selected check.
    try {
        selectedCheckId = (c.id ?? c.square_order_id) ?? null;
        if (typeof allChecks !== 'undefined' && Array.isArray(allChecks)) {
            const k = selectedCheckId;
            const i = allChecks.findIndex((x) => (x.id ?? x.square_order_id) === k);
            if (i >= 0) allChecks[i] = c; else allChecks.push(c);
        }
    } catch { /* selection bookkeeping only — the batch flow above is unaffected */ }
    try {
        // FB2 correction (A-L1): the adopted check may differ from the
        // one that was selected when the order was sent — rebuild the
        // claims / selection mirror for IT, not the previous check's,
        // so claimsByIdx and items are never stale until the next poll.
        applyCheckClaims(c);
    } catch { /* claims mirror only — the next poll rebuilds it */ }
}

async function submitOrder() {
    if (ordering || cartCount() === 0) return;
    ordering = true; setNotice(null); render(true);
    let failKey = 'orderFailed';
    let partialSent = false;
    // FIX-B1 R2 (L1): which remainder notice a failed remainder send
    // earns — set by the remainder's own outcome below.
    let restFailKey = 'orderRestBlocked';
    try {
        // FPA-18 H3: an unresolved batch from an earlier ambiguous send
        // is resolved FIRST, under its original key — never abandoned
        // or replaced. (A stored batch whose items still equal the
        // cart needs no separate resolution: the send below IS its
        // re-send.) If it cannot be resolved, nothing else goes out.
        const stored = loadOrderBatch();
        let batch = null;
        // FIX-B1 M1: auto-resolution is only safe while the stored
        // batch is still part of what the guest is ordering. If they
        // took items OUT of the cart, re-POSTing the batch could cook
        // dishes they dropped; and if the batch never landed, nothing
        // is lost by waiting for staff to confirm the kitchen's state.
        // So: no re-POST, cart untouched, record kept (it may still
        // have landed), and a dedicated ask-your-server notice.
        if (stored && !batchInCart(stored.items)) {
            // FIX-B1 R2 (N-M2): this state is a dead end by design (no
            // re-POST, record kept until a definitive outcome or TTL)
            // — so the notice carries the one explicit exit: the
            // server-confirmed clear control (clearOrderBatch).
            setNotice(t('orderAskServer'), 'err', 'clear-order-batch');
            return;
        }
        if (stored && batchSig(stored.items) === cartSig()) {
            batch = stored; // the send below re-sends this batch as-is
        } else if (stored) {
            const r = await resolveOrderBatch(stored);
            if (r.fate === 'unknown') {
                // FIX-B1 M2: repeated unknown outcomes for this batch
                // stop masquerading as a plain failure — the order
                // may already be with the kitchen.
                if (noteUnknownOutcome(stored) >= ORDER_UNKNOWN_LIMIT) failKey = 'orderAskServer';
                throw new Error(t(failKey));
            }
            if (r.fate === 'landed') {
                // Its items are with the kitchen: take them out of the
                // cart so only the remainder goes out under a new key —
                // the shared items must not be ordered twice.
                subtractFromCart(stored.items);
                // FIX-B1 L4: the cart is about to shrink under the
                // guest — whichever way the rest of this submit goes,
                // the final notice must say so (below).
                partialSent = true;
                if (cartCount() === 0) {
                    menuLoaded = false;
                    view = 'bill';
                    setNotice(r.data.duplicate ? t('orderDup') : t('orderSent'), 'ok');
                    return;
                }
            }
            // 'refused': the batch never landed — the cart below still
            // stands in full and goes out under a fresh key. (Either
            // way the stored batch is consumed: never reuse its key.)
        }
        // FIX-B1 L3: a stored batch is re-sent as the batch's OWN
        // items — the record IS the canonical body for its key. The
        // live cart's insertion order (cartItems()) can differ after
        // remove/re-add, and the server binds the key to ONE cart
        // (cart_hash): a reordered body under the same key draws a
        // definitive 400 that would drop a possibly-landed batch.
        const items = batch ? batch.items : cartItems();
        if (!batch) {
            // The new record notes the check on screen — checkId is a
            // diagnostic field only (FIX-B1 R2 N-M1: nothing drops on
            // it; the record drops on definitive outcomes / TTL).
            batch = { key: uuid(), items, ts: Date.now(), checkId: check?.id ?? null, unknowns: 0 };
            saveOrderBatch(batch);
        }
        // FIX-B2 (FPA-18 M1): snapshot the quantities actually being
        // sent. The success path subtracts ONLY these from the live
        // cart — items the guest adds while the send is in flight
        // must survive it (the old `cart = {}` silently dropped them).
        const sentItems = items.map((it) => ({ menu_item_id: it.menu_item_id, quantity: it.quantity }));
        let out;
        try { out = await postOrder(items, batch.key); } catch {
            // Network/timeout: the order may already be with the
            // kitchen — an unknown outcome, counted like any other.
            // FIX-B1 R2 (L1): for a remainder send this is the
            // "may have been sent" case, never "could not be sent".
            restFailKey = 'orderRestUnknown';
            if (noteUnknownOutcome(batch) >= ORDER_UNKNOWN_LIMIT) { failKey = 'orderAskServer'; restFailKey = 'orderAskServer'; }
            throw new Error(t(failKey));
        }
        const { res, data } = out;
        if (!res.ok) {
            // Definitive 4xx (bad cart, closed kitchen…): the order was
            // refused — drop the key. 409/408/429/5xx and network errors
            // keep it: the order may already be with the kitchen.
            // FIX-B1 R2 (L1/L2): definitiveness is judged per batch
            // (a migrated record's 400 is unknown), and a
            // non-definitive remainder failure earns the
            // "may have been sent" wording, not orderRestBlocked.
            if (isDefinitiveForBatch(res.status, batch)) dropOrderBatch();
            else {
                restFailKey = 'orderRestUnknown';
                if (noteUnknownOutcome(batch) >= ORDER_UNKNOWN_LIMIT) { failKey = 'orderAskServer'; restFailKey = 'orderAskServer'; }
            }
            throw new Error(t(failKey));
        }
        dropOrderBatch();
        subtractFromCart(sentItems); menuLoaded = false;
        adoptOrderedCheck(data.check);
        view = 'bill';
        // FIX-B1 L4: when part of the order was already with the
        // kitchen (the landed resolve above), the plain "order sent"
        // would hide that the cart shrank — name both halves.
        setNotice(partialSent ? t('orderPartSent') : (data.duplicate ? t('orderDup') : t('orderSent')), 'ok');
    } catch {
        // FIX-B1 L4: a remainder that failed after a landed resolve
        // gets its own honest notice, not the generic failure over a
        // silently smaller cart. FIX-B1 R2 (L1): WHICH remainder
        // notice follows the remainder's own outcome — a definitive
        // refusal keeps orderRestBlocked ("could not be sent" is a
        // fact); anything else is orderRestUnknown ("may have been
        // sent"), escalating to orderAskServer at the unknowns limit.
        setNotice(t(partialSent ? restFailKey : failKey));
    } finally {
        ordering = false; render(true);
    }
}

function renderMenu() {
    if (!menuLoaded) {
        return `<div class="empty-state"><h3>${t('menuLoading')}</h3><p>${t('waitMoment')}</p></div>`;
    }
    if (!menuItems.length) {
        return `<div class="empty-state"><h3>${t('noMenu')}</h3><p>${t('askServer2')}</p></div>`;
    }
    const itemsHtml = menuItems.map((m) => {
        const qty = cart[m.id] || 0;
        return `<div class="menu-item-card">
            <div class="menu-item-info">
                <div class="menu-item-title">${esc(m.name)}</div>
                ${m.description ? `<div class="menu-item-desc">${esc(m.description)}</div>` : ''}
                <div class="menu-item-price tabular">${formatMoney(m.priceCents, m.currency)}</div>
            </div>
            <div class="menu-stepper">
                <button data-action="cart" data-v="${esc(m.id)}|-1" aria-label="Decrease quantity" ${ordering ? 'disabled' : ''}>−</button>
                <span class="tabular">${qty}</span>
                <button data-action="cart" data-v="${esc(m.id)}|1" aria-label="Increase quantity" ${ordering ? 'disabled' : ''}>+</button>
            </div>
        </div>`;
    }).join('');
    const total = cartTotal();
    const count = cartCount();
    return `
        ${noticeHtml()}
        <div class="menu-header">
            <h2>${t('menuTitle')}</h2>
            <p>${t('menuSub')}</p>
        </div>
        ${itemsHtml}
        ${count > 0 ? `
            <div class="cart-sticky-bar">
                <div class="cart-sticky-info">
                    <span class="cart-sticky-count">${t('itemsInCart', { n: count })}</span>
                    <span class="cart-sticky-total tabular">${formatMoney(total, menuCurrency())}</span>
                </div>
                <button class="cart-sticky-btn" data-action="order" ${ordering ? 'disabled' : ''}>
                    ${ordering ? t('sending') : t('sendOrder')}
                </button>
            </div>
        ` : ''}`;
}

function renderViewTabs() {
    if (!orderingEnabled) return '';
    return `<div class="split-tabs" style="margin-bottom:12px;">
        <button class="split-tab ${view === 'menu' ? 'active' : ''}" data-action="view" data-v="menu">${t('menuTab')}</button>
        <button class="split-tab ${view === 'bill' ? 'active' : ''}" data-action="view" data-v="bill">${t('billTab')}</button>
    </div>`;
}


// ---- pay ---------------------------------------------------------------------
const UNCONFIRMED = () => t('unconfirmed');
const ASK_STAFF = () => t('askStaff');

async function processPayment(tokenGetter, methodLabel) {
    if (paying || !check || receipt) return;
    const orderId = check.square_order_id;
    // F8-3: snapshot everything the post-response branch needs. The old
    // code read the live globals after the await — a concurrent bill
    // fetch (returning from a wallet sheet / bank app fires
    // visibilitychange) could swap or null them mid-flight, losing the
    // success screen for a charge that had already landed.
    const snapCheck = check;
    const snapItems = items;
    let a = loadAttempt(orderId);
    // C3-8 (M10): a blocked attempt is NOT a dead end — tapping Retry
    // re-sends the SAME frozen attempt under the SAME idempotency key.
    // The server replays a finished key, resumes a never-started one,
    // and re-409s a genuinely unknown one, so the re-check can never
    // charge twice; the old code stranded the phone for the 24h TTL
    // even after staff had reconciled the payment.

    // FIX-B2 (FPA-18 M2) as CORRECTED in the FB2 review round (A-H1):
    // a stored attempt that reaches this point is BY CONSTRUCTION
    // blocked or unconfirmed — every definitive outcome (400 / 402 /
    // 409 payment_failed|cancelled) already discarded it at response
    // time in the branches below. A moved balance therefore must NOT
    // discard it here: if the balance changed BECAUSE this payment
    // landed, clearing the key throws away the one re-check that would
    // have replayed it, and a fresh quote invites a second charge; if
    // it changed because ANOTHER guest paid, the original may still be
    // pending at the provider, with the same double-charge shape. So
    // the retry ALWAYS runs the same-key re-check first (the frozen
    // re-send below): the server replays a landed key, resumes a
    // never-started one, and answers a definitive not-paid where the
    // existing branches clear the attempt — and only THEN does the
    // guest re-quote at the current balance, on their next tap. (An
    // earlier FB2 cut cleared the attempt on any balance change at
    // this spot; that is exactly the key-discard the standing law
    // forbids for unconfirmed outcomes. reconcileAttempt likewise
    // never clears on a poll — it only shows the billChanged notice.)

    const base = a ? { mode: a.mode, amount: a.amount, tip: a.tip } : (() => { const p = payCents(); return { mode, amount: p, tip: tipCentsFor(p) }; })();
    if (!Number.isInteger(base.amount) || base.amount <= 0 || !Number.isInteger(base.tip) || base.tip < 0 || base.tip > base.amount) {
        setNotice(t('validAmount')); render(true); return;
    }

    paying = true; setNotice(null); render(true);
    try {
        let nonce;
        try { nonce = tokenGetter ? await tokenGetter() : await getCardToken(orderId); }
        catch (e) { setNotice(e.message || t('cardEntryFailed')); return; } // no attempt exists yet: nothing to resolve

        if (!a) {
            a = { orderId, key: uuid(), mode: base.mode, amount: base.amount, tip: base.tip, remainingBefore: check.remaining_cents, blocked: false, ts: Date.now() };
            saveAttempt(a); // persisted BEFORE the request: a reload / lost response keeps the key
        }

        let res;
        try {
            res = await fetchTimeout(`/api/checks/${encodeURIComponent(orderId)}/pay?table_token=${encodeURIComponent(tableToken)}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ mode: a.mode, amount_cents: a.amount, tip_cents: a.tip, card_nonce: nonce, idempotency_key: a.key, device_id: deviceId, payment_method: methodLabel || 'card' }),
            }, 45000);
        } catch { setNotice(UNCONFIRMED()); return; } // network error / timeout: outcome unknown -> keep the attempt

        const data = await res.json().catch(() => ({}));
        const code = data.code;

        if (res.ok) {
            clearAttempt(orderId);
            // C3-8 (M9): remember THIS device's payment either way. When
            // someone else later completes the check, the success screen
            // (renderInner's completed branch) must show — and bind the
            // receipt options to — the guest's OWN payment, not the full
            // check with payment_id undefined. Claims are not a
            // double-charge risk here: the server releases the payer's
            // claims on a successful items payment.
            const paidItems = a.mode === 'items'
                ? snapCheck.items.filter((_, idx) => snapItems[idx])
                : snapCheck.items;
            lastPayment = {
                order_id: orderId,
                items: paidItems.length ? paidItems : snapCheck.items,
                amount_cents: a.amount,
                tip_cents: a.tip,
                total_cents: a.amount + a.tip,
                currency: snapCheck.currency,
                // C-6: the receipt email binds to THIS payment.
                payment_id: data.paymentId ?? null,
            };
            if (data.checkState === 'COMPLETED') {
                receiptChoice = null; receiptPrintState = null; receiptEmailDone = false; receiptEmailDraft = '';
                receipt = { ...lastPayment };
            } else {
                // C3-8 (M6): a bare {} success body (the JSON parse is
                // swallowed by design) must not tell the guest the
                // balance is $0.00 — fall back to the snapshot math; the
                // post-pay bill fetch corrects the figure.
                const rem = Number.isFinite(data.remainingCents) ? data.remainingCents : Math.max(0, snapCheck.remaining_cents - a.amount);
                setNotice(t('paymentReceived', { amt: formatMoney(rem, snapCheck.currency) }), 'ok');
            }
            return;
        }
        if (res.status === 400) { clearAttempt(orderId); setNotice(t('payProcessFailed')); return; }
        if (res.status === 402) { clearAttempt(orderId); setNotice(t('declined')); return; }
        if (res.status === 409 && (code === 'payment_failed' || code === 'payment_cancelled')) {
            clearAttempt(orderId); setNotice(t('attemptFailed')); return;
        }
        if (res.status === 409) { // payment_state_unknown | payment_needs_reconciliation | idempotency_key_reused | anything else
            a.blocked = true; saveAttempt(a); setNotice(ASK_STAFF()); return;
        }
        setNotice(UNCONFIRMED()); // 5xx / 429 / unexpected: unknown outcome -> keep the attempt
    } finally {
        paying = false;
        render(true);
        if (!receipt) fetchBill();
    }
}

// ---- render -------------------------------------------------------------------
function noticeHtml() {
    if (!notice) return '';
    // FIX-B1 R2 (N-M2): a notice may carry ONE explicit guest control.
    // Today only the ask-your-server order state uses it — the
    // server-confirmed clear for a stuck unresolved batch record.
    const btn = notice.act === 'clear-order-batch'
        ? `<button class="btn-primary" data-action="clear-order-batch" style="margin-top:8px;">${esc(t('orderClearBatch'))}</button>`
        : '';
    if (notice.kind === 'ok') return `<div class="alert-box" style="background:#DCFCE7;color:#166534;border-color:#86EFAC;">${esc(notice.text)}${btn}</div>`;
    return `<div class="alert-box">${esc(notice.text)}${btn}</div>`;
}

// C3-8 (L7): the fixed pay footer is ~120px tall bare and ~300px with
// wallets + the card iframe — a static 100px content padding let it hide
// the lowest controls on small phones. The content padding now tracks
// the footer's real height.
function syncFooterPadding() {
    const footer = $('pay-footer');
    const content = document.querySelector('.content');
    if (!footer || !content) return;
    const h = footer.style.display === 'none' ? 0 : footer.offsetHeight;
    content.style.paddingBottom = (h + 24) + 'px';
}

function updatePayButton() {
    const btn = $('btn-pay-main');
    const footer = $('pay-footer');
    if (!check || receipt || check.remaining_cents <= 0) { footer.style.display = 'none'; syncFooterPadding(); return; }
    footer.style.display = 'flex';
    // C3-8 (M11): warm the Square card iframe as soon as the footer is
    // usable, so the guest can type into it before ever tapping Pay
    // (config + attach are cached; repeat renders are no-ops).
    getCardConfig(check.square_order_id).then((cfg) => { if (cfg.provider === 'square') ensureSquareCard(cfg).catch(() => {}); }).catch(() => {});
    setupWallets(); // no-op unless the payable total changed; hides itself when blocked/unavailable
    const a = currentAttempt();
    // C3-8 (M10): a blocked attempt gets a working Retry (same-key
    // re-check) instead of a dead disabled button.
    if (a && a.blocked) { btn.disabled = paying; btn.textContent = paying ? t('processing') : t('retryPayment', { amt: formatMoney(a.amount + a.tip, check.currency) }); syncFooterPadding(); return; }
    if (a) { btn.disabled = paying; btn.textContent = paying ? t('processing') : t('retryPayment', { amt: formatMoney(a.amount + a.tip, check.currency) }); syncFooterPadding(); return; }
    const p = payCents();
    btn.disabled = paying;
    btn.textContent = paying ? t('processing') : t('payBtn', { amt: formatMoney(p + tipCentsFor(p), check.currency) });
    syncFooterPadding();
}

function render(force = false) {
    // Guard (Claude H-1): a throw mid-render must never freeze the guest on a
    // stale bill — log it, clear the render key so the next poll retries, and
    // show the safe fallback if nothing has rendered yet.
    try { renderInner(force); } catch (err) {
        console.error('render failed', err);
        lastRenderKey = null;
        const container = $('main-content');
        if (container && !container.innerHTML) container.innerHTML = '<div class="empty-state"><h3>' + t('couldNotLoad') + '</h3><p>' + t('couldNotLoadBody') + '</p></div>';
    }
}

function renderInner(force = false) {
    const active = document.activeElement;
    const typing = active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA');
    const key = JSON.stringify([lang, table, check, allChecks, selectedCheckId, claimsByIdx, loadFailed, !!receipt, receiptChoice, receiptPrintState, receiptEmailDone, notice, paying, mode, people, items, tipPct, currentAttempt(), view, cart, menuLoaded, orderingEnabled, loyaltyEnabled, rated, ratingDone, ratingResult, reviewUrl, loyaltyResult, loyaltySubmitting]);
    if (!force && key === lastRenderKey) return;            // poll with no change: leave the DOM (and focus) alone
    if (!force && typing) { renderDeferred = true; return; } // never rebuild the DOM under a focused input
    lastRenderKey = key; renderDeferred = false;

    $('table-badge-label').textContent = table ? `${t('tableWord')} ${table.name}` : t('tableWord');
    const container = $('main-content');

    if (!tableToken) { $('pay-footer').style.display = 'none'; container.innerHTML = '<div class="empty-state"><h3>' + t('invalidLink') + '</h3><p>' + t('invalidLinkBody') + '</p></div>'; return; }
    if (loadFailed) { $('pay-footer').style.display = 'none'; container.innerHTML = '<div class="empty-state"><h3>' + t('couldNotLoad') + '</h3><p>' + t('couldNotLoadBody') + '</p></div>'; return; }
    if (receipt) { $('pay-footer').style.display = 'none'; container.innerHTML = noticeHtml() + renderSuccessState(); return; }

    // QR ordering: menu view (guest can browse + order even without a check yet).
    if (orderingEnabled && view === 'menu') {
        $('pay-footer').style.display = 'none';
        container.innerHTML = renderViewTabs() + renderMenu();
        return;
    }

    if (!check) {
        $('pay-footer').style.display = 'none';
        const menuCta = orderingEnabled
            ? `<div class="card" style="text-align:center;"><h2>${t('hungry')}</h2><p style="font-size:0.9rem;color:var(--text-muted);">${t('hungryBody')}</p><button class="btn-primary" data-action="view" data-v="menu">${t('viewMenu')}</button></div>`
            : '';
        container.innerHTML = `${noticeHtml()}${renderViewTabs()}<div class="empty-state"><h3>${!table ? t('loadingBill') : posUnavailable ? t('posUnavailable') : t('billSoon')}</h3><p>${!table ? t('connecting') : posUnavailable ? t('posUnavailableBody') : t('billSoonBody')}</p></div>${menuCta}`;
        return;
    }
    // C3-8 (M9): the success screen includes the notice area here too —
    // receipt errors/confirmations were invisible on this branch.
    if (check.state === 'COMPLETED' || check.remaining_cents <= 0) { $('pay-footer').style.display = 'none'; container.innerHTML = noticeHtml() + renderSuccessState(); return; }

    const a = currentAttempt();
    updatePayButton();

    const itemsHtml = check.items.map((i) => `
        <div class="item-row"><span>${esc(i.quantity)} × ${esc(i.name)}</span><span class="tabular">${formatMoney(i.amount_cents, check.currency)}</span></div>`).join('');
    // C3-8 (H3): tender amount_cents is tip-INCLUSIVE (POS contract
    // F2-13) while check.total_cents is not — "Already paid" rows net
    // the tip out (the API carries tip_cents alongside since v0.10.6),
    // so the rows can add up against the bill total.
    const tendersHtml = check.tenders && check.tenders.length ? `
        <div style="margin-top:12px;padding-top:12px;border-top:1px dashed var(--border);">
            <div style="font-size:0.8rem;font-weight:600;color:var(--text-muted);margin-bottom:6px;">${t('alreadyPaid')}</div>
            ${check.tenders.map((td) => `<div class="item-row" style="color:var(--green);"><span>${t('paymentWord')} (${esc(td.type || t('cardWord'))})</span><span class="tabular"><bdi>−${formatMoney(td.amount_cents - (td.tip_cents || 0), check.currency)}</bdi></span></div>`).join('')}
        </div>` : '';

    let controls = '';
    if (a) {
        controls = `<div class="card"><h2>${a.blocked ? t('attentionTitle') : t('unconfirmedTitle')}</h2>
            <p style="font-size:0.9rem;color:var(--text-muted);">${a.blocked ? t('blockedBody') : t('unconfirmedBody', { amt: formatMoney(a.amount, check.currency), tip: formatMoney(a.tip, check.currency) })}</p></div>`;
    } else {
        controls = `
            <div class="card"><h2>${t('splitPayment')}</h2>
                <div class="split-tabs">
                    ${[['full', t('splitFull')], ['equal', t('splitEqual')], ['custom', t('splitCustom')], ['items', t('splitItems')]].map(([m, label]) => `<button class="split-tab ${mode === m ? 'active' : ''}" data-action="mode" data-v="${m}">${label}</button>`).join('')}
                </div>
                ${renderSplitUI()}
            </div>
            <div class="card"><h2>${t('addTip')}</h2>
                <div class="tip-chips">
                    ${[15, 18, 20, 25, 0].map((p) => `<button type="button" class="tip-chip ${tipPct === p ? 'active' : ''}" data-action="tip" data-v="${p}" aria-pressed="${tipPct === p}">${p === 0 ? t('tipNone') : p + '%'}</button>`).join('')}
                </div>
                <p style="font-size:0.9rem;color:var(--text-muted);text-align:center;">${t('shareTipTotal', { share: formatMoney(payCents(), check.currency), tip: formatMoney(tipCentsFor(payCents()), check.currency), total: formatMoney(payCents() + tipCentsFor(payCents()), check.currency) })}</p>
            </div>`;
    }

    container.innerHTML = `
        ${noticeHtml()}
        ${renderViewTabs()}
        ${renderCheckSwitcher()}
        <div class="card"><h2>${t('itemizedBill')}</h2>
            <div id="items-list">${itemsHtml}</div>
            ${tendersHtml}
            <div class="totals-box">
                <div class="total-line"><span>${t('totalBill')}</span><span class="tabular">${formatMoney(check.total_cents, check.currency)}</span></div>
                <div class="hero-total-line"><span>${t('remainingDue')}</span><span class="tabular">${formatMoney(check.remaining_cents, check.currency)}</span></div>
            </div>
        </div>
        ${controls}`;
}

function renderSplitUI() {
    const cur = check.currency;
    if (mode === 'full') return `<p style="font-size:0.9rem;color:var(--text-muted);">${t('fullBody', { amt: formatMoney(check.remaining_cents, cur) })}</p>`;
    if (mode === 'equal') {
        const share = Math.min(check.remaining_cents, Math.ceil(check.remaining_cents / people));
        // C3-8 (M5): equal split divides the REMAINING balance (so a late
        // payer's share is right) — the copy now says exactly that
        // instead of implying a split of the original total.
        return `<div class="stepper"><button data-action="equal" data-v="-1">-</button><span>${t('splitRest', { n: people })}</span><button data-action="equal" data-v="1">+</button></div>
            <p style="font-size:0.9rem;color:var(--text-muted);text-align:center;">${t('yourShare')} <strong class="tabular">${formatMoney(share, cur)}</strong></p>`;
    }
    if (mode === 'custom') {
        // F8-5: type=text + inputmode — type=number silently swallows
        // native-script digits on mobile keyboards.
        return `<div class="input-group"><label>${t('customAmount')}</label>
            <input type="text" dir="ltr" inputmode="decimal" step="0.01" min="0" max="${check.remaining_cents / 100}" value="${customCents ? (customCents / 100).toFixed(2) : ''}" data-input="custom" placeholder="0.00"></div>`;
    }
    // Group Pay: tap the items YOU had — your claim shows on everyone's phone
    // so nothing is paid twice. Items claimed by another phone are locked.
    const myTotal = check.items.reduce((sum, it, idx) => sum + (items[idx] ? it.amount_cents : 0), 0);
    const claimedCount = check.items.reduce((n, it, idx) => n + (claimAt(idx) ? 1 : 0), 0);
    // C3-8 (H3): net of tip, same as the "Already paid" rows — the raw
    // tender sum is tip-inclusive and overstated progress vs the total.
    const paidSoFar = (check.tenders || []).reduce((s, td) => s + td.amount_cents - (td.tip_cents || 0), 0);
    return `
        <p style="font-size:0.85rem;color:var(--text-muted);margin-bottom:10px;">${t('myItemsHelp')}</p>
        <div class="items-select-list">
            ${check.items.map((it, idx) => {
                const c = claimAt(idx);
                // FB2 correction (A-H2): a paid item renders SETTLED —
                // never checked, never selectable — whoever paid it.
                const paid = !!c && c.status === 'paid';
                const mine = !paid && !!items[idx];
                const taken = !!c && !mine;
                return `<label class="item-checkbox" style="${mine ? 'border-color:var(--navy);border-width:2px;' : ''}${taken ? 'opacity:0.55;' : ''}"><input type="checkbox" ${mine ? 'checked' : ''} ${taken ? 'disabled' : ''} data-item="${idx}">
                <div style="flex:1;display:flex;justify-content:space-between;"><span>${esc(it.quantity)} × ${esc(it.name)}${paid ? ` · ✓ ${t('alreadyPaid')}` : (taken ? ` · 🔒 ${t('taken')}` : '')}</span><span class="tabular">${formatMoney(it.amount_cents, cur)}</span></div></label>`;
            }).join('')}
        </div>
        <p style="font-size:0.85rem;color:var(--text-muted);text-align:center;">${t('claimedProgress', { n: claimedCount, total: check.items.length })} · ${t('paidSoFar', { amt: formatMoney(paidSoFar, cur), total: formatMoney(check.total_cents, cur) })}</p>
        ${myTotal > 0 ? `<p style="font-size:0.95rem;text-align:center;margin-top:8px;">${t('yourShare')} <strong class="tabular">${formatMoney(Math.min(check.remaining_cents, myTotal), cur)}</strong></p>` : ''}`;
}

// FPA-18 H2: THIS device's own payment on the CURRENT check — the
// receipt (set when our own payment completed the check) or, when
// someone else completed the check afterwards, our earlier partial
// payment (lastPayment). Receipt-print, receipt-email and loyalty all
// bind to THIS payment: the server requires its payment_id, and
// another guest's payment must never be substituted. (Same source
// renderSuccessState prefers for display, C3-8 M9.)
function ownPayment() {
    if (receipt) return receipt;
    if (lastPayment && check && lastPayment.order_id === check.square_order_id) return lastPayment;
    return null;
}
function ownPaymentId() {
    return ownPayment()?.payment_id ?? undefined;
}

function renderSuccessState() {
    // C3-8 (M9): prefer the guest's OWN payment snapshot — when someone
    // else completed the check, `check` is the full bill and carries no
    // payment_id for this guest's receipt options.
    const src = ownPayment() || check;
    // C3-8 (M1): the receipt must add up. When the payment's amount does
    // not equal the listed items' sum (equal/custom splits carry the
    // full check's items against a partial payment), show one honest
    // "Your share of the check" line instead of items that cannot sum
    // to the total; the tip is always its own row.
    const itemsSum = src.items.reduce((s, i) => s + i.amount_cents, 0);
    const hasBreakdown = typeof src.amount_cents === 'number';
    const itemRows = hasBreakdown && itemsSum !== src.amount_cents
        ? `<div class="item-row"><span>${t('yourShareOfCheck')}</span><span class="tabular">${formatMoney(src.amount_cents, src.currency)}</span></div>`
        : src.items.map((i) => `<div class="item-row"><span>${esc(i.quantity)} × ${esc(i.name)}</span><span class="tabular">${formatMoney(i.amount_cents, src.currency)}</span></div>`).join('');
    const tipRow = hasBreakdown && src.tip_cents > 0
        ? `<div class="total-line"><span>${t('tipWord')}</span><span class="tabular">${formatMoney(src.tip_cents, src.currency)}</span></div>` : '';
    // FPA-18 H2: a guest who never paid on this check (they opened the
    // page after someone else settled it) gets a neutral "bill settled"
    // header — not "Payment Successful / your payment has been
    // processed" — and no receipt options: those actions bind to a
    // payment_id this guest does not have (the server 400s without one).
    const mine = ownPayment();
    return `<div class="success-box"><div class="success-icon">✓</div>
        <h2>${mine ? t('paySuccess') : t('billSettled')}</h2>
        <p style="color:var(--text-muted);font-size:0.9rem;margin-bottom:20px;">${mine ? t('thanksDining') : t('billSettledBody')}</p>
        <div class="card" style="text-align:start;"><h2>${t('receiptSummary')}</h2>
            ${itemRows}
            <div class="totals-box">${tipRow}<div class="total-line"><span>${t('totalSettled')}</span><span class="tabular">${formatMoney(src.total_cents, src.currency)}</span></div></div>
        </div>
        ${ownPaymentId() ? renderReceiptOptions() : ''}
        </div>
        ${renderRating()}
        ${renderLoyalty()}`;
}

// Receipt delivery is chosen on the guest's PHONE (this page). "Print"
// sends the receipt to the table's own STT-101 device — the device has
// no receipt UI of its own, it just polls and prints queued jobs.
function renderReceiptOptions() {
    const printStatus = receiptPrintState === 'printing' ? `<p style="font-size:0.9rem;color:var(--text-muted);text-align:center;">${t('receiptPrinting')}</p>`
        : receiptPrintState === 'done' ? `<p style="font-size:0.9rem;text-align:center;">${t('receiptPrintedOk')}</p>`
        : receiptPrintState === 'already' ? `<p style="font-size:0.9rem;text-align:center;">${t('receiptAlreadyPrinted')}</p>`
        : receiptPrintState === 'unavailable' ? `<p style="font-size:0.9rem;text-align:center;">${t('receiptPrintUnavailable')}</p>`
        : receiptPrintState === 'failed' ? `<p style="font-size:0.9rem;text-align:center;">${t('receiptPrintFailed')}</p>` : '';
    if (!receiptChoice) {
        // v0.9.0: on the Starter tier (printEnabled false) only the Email
        // and No-receipt options exist — there is no printer to send to.
        return `<div class="card" style="text-align:start;"><h2>${t('receiptOptions')}</h2>
        <div style="display:flex;flex-direction:column;gap:10px;">
            ${printEnabled ? `<button class="btn-primary" data-action="rc-print">${t('printReceipt')}</button>` : ''}
            <button class="btn-primary" data-action="rc-email" style="background:var(--blue);">${t('emailReceipt')}</button>
            ${printEnabled ? `<button class="btn-primary" data-action="rc-both" style="background:var(--blue);">${t('printAndEmail')}</button>` : ''}
            <button class="btn-primary" data-action="rc-none" style="background:var(--text-muted);">${t('noReceipt')}</button>
        </div></div>`;
    }
    if (receiptChoice === 'none') {
        return `<div class="card"><p style="text-align:center;">${t('noReceiptOk')}</p></div>`;
    }
    // F8-Low: a failed/unavailable print used to leave no way to retry —
    // the choice buttons were gone. Offer the print action again.
    // C3-8 (L10): the retry must NOT reset the guest's choice — it used
    // to fire the rc-print action, silently turning a Print + Email
    // guest into a Print-only one and wiping the email form.
    const printRetry = printEnabled && (receiptPrintState === 'failed' || receiptPrintState === 'unavailable')
        ? `<div style="text-align:center;margin-bottom:10px;"><button class="btn-primary" data-action="rc-reprint">${t('printReceipt')}</button></div>` : '';
    const emailPart = receiptChoice === 'email' || receiptChoice === 'both'
        ? (receiptEmailDone
            ? ''
            : `<div id="email-receipt-box" class="card" style="text-align:start;">
            <input id="receipt-email" dir="ltr" type="email" placeholder="your@email.com" value="${esc(receiptEmailDraft)}"
                style="width:100%;padding:12px;border:1px solid var(--border);border-radius:10px;font-size:1rem;margin-bottom:10px;">
            <button class="btn-primary" data-action="email-send">${t('sendReceipt')}</button>
        </div>`)
        : '';
    return printStatus + printRetry + emailPart;
}

async function requestReceiptPrint() {
    if (receiptPrintState === 'printing' || receiptPrintState === 'done') return;
    receiptPrintState = 'printing';
    render(true);
    try {
        const res = await fetchTimeout(`/api/t/${encodeURIComponent(tableToken)}/receipt-print`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ payment_id: ownPaymentId() }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'print failed');
        receiptPrintState = data.printed ? 'done' : (data.reason === 'already_printed' ? 'already' : 'unavailable');
    } catch {
        receiptPrintState = 'failed';
    }
    render(true);
}

let receiptEmailSending = false;
async function sendReceiptEmail() {
    if (receiptEmailSending) return; // F8-Low: a double tap could error after success
    const input = document.getElementById('receipt-email');
    const email = input ? input.value.trim() : '';
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        setNotice(t('validEmail'));
        render(true);
        return;
    }
    receiptEmailSending = true;
    setNotice(null);
    try {
        const res = await fetchTimeout(`/api/t/${encodeURIComponent(tableToken)}/receipt-email`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, payment_id: ownPaymentId() }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(t('receiptSendFailed'));
        receiptEmailDone = true;
        setNotice(t('receiptSentTo', { email }), 'ok');
    } catch {
        setNotice(t('receiptSendFailed'));
    } finally {
        receiptEmailSending = false;
    }
    render(true);
}

// ---- events (no inline handlers: CSP-friendly) ---------------------------------
// Wallet buttons: the Square SDK renders its own button inside these mounts;
// a click anywhere on the mount starts the wallet sheet for the frozen total.
$('apple-pay-button').addEventListener('click', () => {
    if (!walletState.apple) return;
    // F8-4: never open a sheet whose total no longer matches the amount
    // processPayment will charge — rebuild and ask for a fresh tap.
    const nowKey = check ? `${check.square_order_id}|${effectiveTotalCents()}|${check.currency || 'CAD'}` : '';
    if (walletState.key !== nowKey) { setupWallets(); setNotice(t('tapAgain')); render(true); return; }
    processPayment(() => walletTokenize('apple'), 'apple_pay');
});
$('google-pay-button').addEventListener('click', () => {
    if (!walletState.google) return;
    const nowKey = check ? `${check.square_order_id}|${effectiveTotalCents()}|${check.currency || 'CAD'}` : '';
    if (walletState.key !== nowKey) { setupWallets(); setNotice(t('tapAgain')); render(true); return; }
    processPayment(() => walletTokenize('google'), 'google_pay');
});
document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-action]');
    if (!el) return;
    switch (el.dataset.action) {
        case 'mode': mode = el.dataset.v; setNotice(null); render(true); break;
        case 'check': selectCheckByKey(el.dataset.v); break;
        case 'equal': people = Math.min(12, Math.max(2, people + Number(el.dataset.v))); render(true); break;
        case 'tip': tipPct = Number(el.dataset.v); render(true); break;
        case 'pay': processPayment(); break;
        case 'view':
            view = el.dataset.v;
            if (view === 'menu') loadMenu();
            else render(true);
            break;
        case 'cart': {
            if (ordering) break; // FIX-B2 (FPA-18 M1): the cart is frozen while a send is in flight (buttons render disabled too)
            const [id, d] = el.dataset.v.split('|');
            const q = Math.max(0, Math.min(20, (cart[id] || 0) + Number(d)));
            if (q === 0) delete cart[id]; else cart[id] = q;
            render(true);
            break;
        }
        case 'order': submitOrder(); break;
        case 'clear-order-batch': clearOrderBatch(); break;
        case 'rate': {
            const s = Number(el.dataset.v);
            if (s >= 4) submitRating(s);
            else { rated = s; render(true); }
            break;
        }
        case 'rate-submit': {
            const ta = document.getElementById('rating-comment');
            submitRating(rated, ta ? ta.value : null);
            break;
        }
        case 'loyalty': submitLoyalty(); break;
        case 'rc-print': receiptChoice = 'print'; requestReceiptPrint(); render(true); break;
        case 'rc-reprint': requestReceiptPrint(); render(true); break; // C3-8 (L10): retry keeps the guest's existing choice
        case 'rc-email': receiptChoice = 'email'; render(true); break;
        case 'rc-both': receiptChoice = 'both'; requestReceiptPrint(); render(true); break;
        case 'rc-none': receiptChoice = 'none'; render(true); break;
        case 'email-send': sendReceiptEmail(); break;
    }
});
document.addEventListener('input', (e) => {
    if (e.target.matches && e.target.matches('[data-input="custom"]')) {
        // C3-8 (M4): a comma followed by 1–2 digits at the END is a
        // decimal comma ("12,50" = $12.50 across much of the world), not
        // a thousands separator — stripping every comma turned it into
        // $1,250, which the cap then silently made the full balance.
        let raw = normalizeDigits(e.target.value);
        if (!raw.includes('.')) raw = raw.replace(/,(\d{1,2})$/, '.$1');
        const v = parseFloat(raw.replace(/,/g, ''));
        customCents = Number.isFinite(v) && v > 0 ? Math.round(v * 100) : 0;
        updatePayButton(); // label only: do not rebuild the DOM while typing
    }
    if (e.target.matches && e.target.id === 'loyalty-phone') {
        loyaltyPhone = e.target.value;
    }
    if (e.target.matches && e.target.id === 'receipt-email') {
        receiptEmailDraft = e.target.value; // C3-8 (M20)
    }
    if (e.target.matches && e.target.id === 'rating-comment') {
        // don't re-render while typing the comment
    }
});
document.addEventListener('change', (e) => {
    if (e.target.matches && e.target.matches('[data-item]')) { toggleClaim(Number(e.target.dataset.item), e.target.checked); }
    // C3-8 (M4): an over-balance custom amount used to be capped
    // silently at payment time — say so when the field loses focus.
    if (e.target.matches && e.target.matches('[data-input="custom"]') && check && customCents > check.remaining_cents) {
        setNotice(t('cappedNotice', { amt: formatMoney(check.remaining_cents, check.currency) }));
        render(true);
    }
});

// Group Pay: claim/unclaim an item on the server; the bill poll then shows
// the new state on every phone at the table.
async function toggleClaim(idx, want) {
    if (!check) return;
    const it = check.items[idx];
    if (!it) return;
    const had = !!items[idx];
    if (want) items[idx] = true; else delete items[idx]; // optimistic; the poll confirms
    render(true);
    let failed = false;
    try {
        const res = await fetchTimeout(`/api/checks/${encodeURIComponent(check.square_order_id)}/claims?table_token=${encodeURIComponent(tableToken)}`, {
            method: want ? 'POST' : 'DELETE',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ item_index: idx, fingerprint: itemFp(it), device_id: deviceId }),
        });
        if (!res.ok) {
            failed = true;
            const data = await res.json().catch(() => ({}));
            setNotice(res.status === 409 ? t('justClaimed') : t('claimFailed'));
        }
    } catch { failed = true; setNotice(t('claimFailed')); }
    // F8-12: a failed claim must not leave the optimistic selection in
    // place — the guest could otherwise pay for an item they never got.
    if (failed) { if (had) items[idx] = true; else delete items[idx]; render(true); }
    fetchBill();
}
document.addEventListener('focusout', () => { if (renderDeferred) setTimeout(() => render(true), 0); });
window.addEventListener('resize', () => syncFooterPadding()); // C3-8 (L7)
document.addEventListener('visibilitychange', () => { if (!document.hidden) { pollDelayMs = POLL_MIN_MS; fetchBill(); } });

// H-3/G-5: adaptive poll backoff. A fixed 5s poll from every phone at a
// table (16+ phones on one venue IP) saturated the shared rate bucket and
// cost a live POS call per poll per check. The delay now doubles while
// the bill is unchanged (5s -> 10s -> 20s -> 30s cap) and snaps back to
// 5s the moment anything changes, so a fresh tender still appears fast.
const POLL_MIN_MS = 5000;
const POLL_MAX_MS = 30000;
let pollDelayMs = POLL_MIN_MS;
let lastBillSig = null;
function billSig() {
    if (!check) return table ? 'table-only' : 'none';
    return [check.square_order_id, check.state, check.remaining_cents, check.total_cents, JSON.stringify(claimsByIdx)].join('|');
}
async function pollTick() {
    if (!document.hidden && !paying) {
        await fetchBill();
        const sig = billSig();
        if (sig === lastBillSig) pollDelayMs = Math.min(POLL_MAX_MS, pollDelayMs * 2);
        else { lastBillSig = sig; pollDelayMs = POLL_MIN_MS; }
    }
    setTimeout(pollTick, pollDelayMs);
}
setTimeout(pollTick, POLL_MIN_MS);
sweepAttempts();
render(true);
fetchBill();

    