#include "../ptt_core.h"
#include <cstdio>
#include <cstdlib>
using namespace sba::ptt;
static int fails = 0;
#define CHECK(c) do { if (!(c)) { std::printf("FAIL line %d: %s\n", __LINE__, #c); ++fails; } } while (0)
static bool has(const Acts& a, int vk, bool d) { for (auto& x : a) if (x.first == vk && x.second == d) return true; return false; }
int main() {
    {
        Core c; c.setSpec({0xA2, 'P'});
        c.onKey(0xA2, true);
        auto a = c.hold(true);
        CHECK(a.size() == 1 && has(a, 'P', true));
        auto r = c.release();
        CHECK(r.size() == 1 && has(r, 'P', false));
        CHECK(!c.onKey(0xA2, false));
        c.hold(true);
        c.onKey('P', true);
        r = c.release();
        CHECK(r.size() == 1 && has(r, 0xA2, false));
        CHECK(!c.onKey('P', false));
    }
    { // F23 already held, released mid-sound, pressed again, then a normal cycle
        Core c; c.setSpec({0x86});
        CHECK(!c.onKey(0x86, true));
        CHECK(c.hold(true).empty());
        CHECK(c.onKey(0x86, false));
        CHECK(!c.onKey(0x86, true));
        CHECK(c.release().empty());
        CHECK(!c.onKey(0x86, false));
        CHECK(c.belt().empty());
        CHECK(has(c.hold(true), 0x86, true));
        CHECK(has(c.release(), 0x86, false));
        CHECK(c.release().empty());
    }
    { // plain: press, release
        Core c; c.setSpec({0x7C});  // F13
        auto a = c.hold(true); CHECK(a.size() == 1 && has(a, 0x7C, true));
        auto r = c.release();  CHECK(r.size() == 1 && has(r, 0x7C, false));
    }
    { // user already holds the key: we neither press nor release
        Core c; c.setSpec({0x7C});
        CHECK(!c.onKey(0x7C, true)); CHECK(c.physical());
        auto a = c.hold(true); CHECK(a.empty());
        auto r = c.release(); CHECK(r.empty());
    }
    { // user releases during the sound: swallowed, our release at the end lets go
        Core c; c.setSpec({0x7C});
        c.hold(true);
        CHECK(!c.onKey(0x7C, true));          // user presses too
        CHECK(c.onKey(0x7C, false));          // user lets go -> swallowed
        auto b = c.belt(); CHECK(has(b, 0x7C, true));
        auto r = c.release(); CHECK(has(r, 0x7C, false));
    }
    { // keepHeld off: the user's release passes through
        Core c; c.setSpec({0x7C});
        c.hold(false);
        c.onKey(0x7C, true);
        CHECK(!c.onKey(0x7C, false));
    }
    { // user presses again after a swallowed release and still holds at the end: no release from us
        Core c; c.setSpec({0x7C});
        c.hold(true); c.onKey(0x7C, true); CHECK(c.onKey(0x7C, false));
        CHECK(!c.onKey(0x7C, true));
        auto r = c.release(); CHECK(r.empty());
    }
    { // other keys are never looked at
        Core c; c.setSpec({0x7C});
        c.hold(true);
        CHECK(!c.onKey(0x41, false)); CHECK(!c.onKey(0x41, true));
    }
    { // combo Ctrl+Shift+P: modifiers first when pressing, reverse order on release; left/right match
        Core c; c.setSpec({0xA2, 0xA0, 'P'});
        auto a = c.hold(true); CHECK(a.size() == 3 && a[0].first == 0xA2 && a[2].first == 'P');
        auto r = c.release(); CHECK(r.size() == 3 && r[0].first == 'P' && r[2].first == 0xA2);
        c.onKey(0x11, true); c.onKey(0x10, true); c.onKey('P', true);   // generic ctrl/shift codes
        CHECK(c.physical());
    }
    { // empty spec: nothing happens
        Core c; CHECK(c.hold(true).empty()); CHECK(c.release().empty()); CHECK(!c.onKey(0x41, true));
    }
    std::printf(fails ? "FAILED\n" : "all ok\n");
    return fails ? 1 : 0;
}
