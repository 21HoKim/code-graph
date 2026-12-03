/* What a function takes and gives back, call by call: at the Function level, select `total` and press P. */
#include <stdbool.h>
#include <stdio.h>
#include <string.h>

struct order {
  const char *item;
  int qty;
  double price;
};

static bool valid(const struct order *o) { return o->qty > 0 && strlen(o->item) > 0; }

static double line_total(const struct order *o, double discount) { return o->qty * o->price * (1.0 - discount); }

static double total(const struct order *orders, int n, double discount) {
  double sum = 0;
  for (int i = 0; i < n; i++) {
    bool ok = valid(&orders[i]);              /* the result goes to `ok` */
    if (ok) sum += line_total(&orders[i], discount);
  }
  return sum;
}

static double with_tax(double amount) { return amount * 1.1; }

int main(void) {
  struct order orders[] = {{"tea", 3, 2.5}, {"cake", 1, 4.0}, {"", 2, 1.0}};
  double t = total(orders, 3, 0.1);
  double full = total(orders, 3, 0.0);       /* the same callee twice: two rows, one wire */
  printf("%.2f %.2f\n", with_tax(t), full);
  return 0;
}
