// Local ESLint rule for money: code may not convert between dollars and cents by hand.
// packages/money is the one place that does. A name can't show what is money, so every
// multiplication or division by 100 is refused except the forms that are plainly not a
// conversion. See docs/conventions.md, "Money is converted in one place".
import { baselineSchema, withBaseline } from "./eslint-baseline.mjs";

const isHundred = (node) => node.type === "Literal" && node.value === 100;
const isRatio = (node) => node.type === "BinaryExpression" && node.operator === "/";
const isHundredth = (node) => isRatio(node) && isHundred(node.right);

/** What `node` multiplies by 100, or null when it is no such product. */
function timesHundred(node) {
  if (node.type !== "BinaryExpression" || node.operator !== "*") return null;
  if (isHundred(node.right)) return node.left;
  return isHundred(node.left) ? node.right : null;
}

/** The name of a variable or a property; empty for anything else. */
const nameOf = (node) =>
  node.type === "Identifier" ? node.name : node.type === "MemberExpression" && !node.computed ? node.property.name : "";
const isPercent = (node) => /(pct|percent)$/i.test(nameOf(node));
const isConstant = (node) => (node.type === "Literal" && typeof node.value === "number") || /^[A-Z][A-Z0-9_]*$/.test(nameOf(node));

/** `Math.ceil(x / 100)`, or floor or round: the inner half of rounding to a hundred. */
const isRoundedHundredth = (node) =>
  node.type === "CallExpression" &&
  node.callee.type === "MemberExpression" &&
  nameOf(node.callee.object) === "Math" &&
  ["ceil", "floor", "round"].includes(nameOf(node.callee)) &&
  node.arguments.length === 1 &&
  isHundredth(node.arguments[0]);

const TO_CENTS = "Multiplying by 100 turns dollars into cents by hand. Use dollarsToCents from @checkin/money.";
const TO_DOLLARS =
  "Dividing by 100 turns cents into dollars by hand. From @checkin/money, use formatCents to show an amount, centsToDollars for a number or centsToDecimalString for plain text.";

const noHandConversion = {
  meta: { type: "problem", schema: baselineSchema, docs: { description: "Forbid converting between dollars and cents outside @checkin/money" } },
  create(context) {
    const r = withBaseline(context, "no-hand-conversion", process.env.MONEY_BASELINE === "off", (d) => context.report(d));
    return {
      BinaryExpression(node) {
        const factor = timesHundred(node);
        if (factor) {
          if (!isPercent(factor) && !isConstant(factor) && !isRatio(factor) && !isRoundedHundredth(factor)) r.hit(node, TO_CENTS);
        } else if (isHundredth(node) && !isPercent(node.left)) {
          const { parent } = node;
          if (!(isRoundedHundredth(parent) && timesHundred(parent.parent) === parent)) r.hit(node, TO_DOLLARS);
        }
      },
      AssignmentExpression(node) {
        if (!isHundred(node.right) || isPercent(node.left)) return;
        if (node.operator === "*=") r.hit(node, TO_CENTS);
        else if (node.operator === "/=") r.hit(node, TO_DOLLARS);
      },
      "Program:exit"(program) {
        r.done(program);
      },
    };
  },
};

const plugin = {
  meta: { name: "checkin-money" },
  rules: { "no-hand-conversion": noHandConversion },
};
export default plugin;
