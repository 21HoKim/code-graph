// What a function takes and gives back, call by call: at the Function level, select `Cart::total` and press P.
#include <cstdio>
#include <string>
#include <vector>

struct Item {
  std::string name;
  int qty;
  double price;
};

class Cart {
 public:
  void add(const std::string& name, int qty, double price) { items_.push_back({name, qty, price}); }

  double total(double discount) const {
    double sum = 0;
    for (const Item& it : items_) {
      bool ok = valid(it);                     // the result goes to `ok`
      if (ok) sum += lineTotal(it, discount);
    }
    return sum;
  }

 private:
  static bool valid(const Item& it) { return it.qty > 0 && !it.name.empty(); }
  static double lineTotal(const Item& it, double discount) { return it.qty * it.price * (1.0 - discount); }

  std::vector<Item> items_;
};

static double withTax(double amount) { return amount * 1.1; }

int main() {
  Cart cart;
  cart.add("tea", 3, 2.5);
  cart.add("cake", 1, 4.0);                    // the same callee twice: two rows, one wire
  double t = cart.total(0.1);
  std::printf("%.2f\n", withTax(t));
  return 0;
}
