import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ASSET } from '../room/css';
import { useVyom, VyomAnchor } from '../vyom';
import { nextFrame, sleep, triggerWhenIdle, waitFor, waitWhileBusy } from '../vyom/sequencing';
import { vyomOwner } from './chat';
import { ChatThread, Composer } from './HomeChat';
import { LESSONS, STATS, type LessonCard } from './lessons';
import { RotatingGoals } from './RotatingGoals';
import { useHomeChat, type GoalChat } from './useHomeChat';
// The room's stylesheet carries the Tabler icon font and the Mantine tokens
// the design draws on, and the home page is shown before the room ever
// mounts — so it is pulled in here rather than left to the room.
import '../room/prototype.css';
import './home.css';

/** How long the hero's launch plays before the journey opens — the design's `doLaunch`. */
const LAUNCH_MS = 1050;

/**
 * How long he is given to reach a line before its text appears.
 *
 * The artboard never raises its busy flag for a walk, so these are clock
 * values: the long one covers the scale-down and the walk from the hero to
 * his first seat, the short one a hop from the typing row to the line that
 * replaces it.
 */
const ARRIVE_FROM_HERO_MS = 1000;
const ARRIVE_MS = 400;

/** How long a walk takes — the scroll hook is muted for this long after a move goes out. */
const WALK_MS = 1000;

/** His size in the chat and in the hero: the artboard's `scale`, a percentage. */
const CHAT_SCALE = 35;
const FULL_SCALE = 100;
/** How long the size change takes when he goes back to the hero. */
const SCALE_MS = WALK_MS;

/**
 * Into the chat he glides and shrinks with the page, not after it: the same
 * length and curve as the thread sliding in (`.home__thread` in home.css,
 * 0.1s delay + 0.5s, `cubic-bezier(0.4, 0, 0.2, 1)`), started on the same
 * frame, so he lands on his seat as the thread comes to rest.
 */
const ENTER_MS = 600;
const ENTER_EASE = cubicBezier(0.4, 0, 0.2, 1);

/** A CSS `cubic-bezier()` timing function, as progress → eased progress. */
function cubicBezier(x1: number, y1: number, x2: number, y2: number) {
  const at = (a: number, b: number, t: number) => 3 * a * t * (1 - t) ** 2 + 3 * b * t * t * (1 - t) + t ** 3;
  return (x: number) => {
    if (x <= 0 || x >= 1) return Math.min(1, Math.max(0, x));
    // Solve for the curve parameter whose x is the given progress.
    let lo = 0;
    let hi = 1;
    let t = x;
    for (let i = 0; i < 24; i += 1) {
      if (at(x1, x2, t) < x) lo = t;
      else hi = t;
      t = (lo + hi) / 2;
    }
    return at(y1, y2, t);
  };
}

const smoothstep = (k: number) => k * k * (3 - 2 * k);

/**
 * Runs `step` with eased progress 0 → 1 over `ms`, and returns a cancel. A
 * timer rather than a frame loop, so a tab that is not being painted still
 * finishes it.
 */
function tween(ms: number, ease: (k: number) => number, step: (e: number) => void) {
  const t0 = performance.now();
  const id = window.setInterval(() => {
    const k = Math.min(1, (performance.now() - t0) / ms);
    step(ease(k));
    if (k >= 1) window.clearInterval(id);
  }, 16);
  return () => window.clearInterval(id);
}

/**
 * The page's own motion has to land before a seat can be measured.
 *
 * Anchors are measured from the DOM, and a transform mid-flight measures
 * where the element is now, not where it will stop. The hero and the thread
 * slide in and out, so their transforms are polled until they read `none`,
 * up to this ceiling — generous, because a document that is not being
 * painted (a background tab) advances its transitions only when it is; a
 * new row rises over 0.3s, which is waited out by the clock. A seat read
 * before that lands sends him to the wrong place — or, for the hero, off the
 * top of the screen.
 */
const SLIDE_MAX_MS = 4000;
const ROW_IN_MS = 320;
/**
 * While the thread scrolls he stays inside its window: his seat may leave
 * through the top or the bottom, but he stops at the edge and waits there —
 * this far in from the thread's visible top and bottom, so the small
 * character is wholly in view (the top also clears the chrome that overlaps
 * the thread's first rows).
 */
const STICK_TOP_PX = 136;
const STICK_BOTTOM_PX = 56;

interface HomePageProps {
  /** Called with the lesson id when a class is opened. */
  onOpenLesson: (lessonId: string) => void;
  /** Opens the Practice placeholder (the design's Assessments page is not in this build). */
  onOpenChallenges: () => void;
  /** Opens the Chapter Journey. */
  onOpenJourney: () => void;
  /** Opens the Goals Journey — the design's Goal Page. */
  onOpenGoal: () => void;
  /** The profile tile: replays the onboarding. */
  onOpenOnboarding: () => void;
  /** Opened from the Goal Page's "set / change goal": the chat starts in that thread. */
  goalChat?: GoalChat | null;
  studentName: string;
  /** Set while a transition is running, so a second tap cannot restart it. */
  disabled?: boolean;
}

/**
 * The landing screen, ported from the design's `Home Page.dc.html`.
 *
 * That file is a shell: the screen itself is built by `app-cosmos.js`, whose
 * home branch is reproduced here — the left rail, goal chrome, orbiting hero,
 * "Pick up where you left off" tiles and the chat. The chat is the design's
 * `HomeChat`: sending from the hero slides the thread in over it, Vyom works
 * through the demo's doubt in stages, checks in, and compresses the thread
 * into a summary once it is understood.
 *
 * Vyom is not drawn here: he lives on the app-wide stage, and this page only
 * marks where he should stand with a slot anchor — in the hero, or, with the
 * chat open, beside his newest line, which he walks down to as the thread
 * grows. He is small in the chat (`scale` 35) and full-size in the hero
 * (`scale` 100), eased between the two.
 *
 * The rail is the design's navigation: Goals and Chapters open the hosted
 * design pages; Practice opens the placeholder, since the design's page is
 * not in this build; the profile tile is inert for the same reason.
 *
 * Nothing here takes part in the page transition individually — the shell
 * fades the whole frame. Vyom is outside it, which is what leaves him standing
 * while the page goes.
 */
export function HomePage({
  onOpenLesson,
  onOpenChallenges,
  onOpenJourney,
  onOpenGoal,
  onOpenOnboarding,
  goalChat = null,
  studentName,
  disabled = false,
}: HomePageProps) {
  const chat = useHomeChat({ goalChat, onGoalDone: onOpenGoal });
  const { convo, messages, thinking, exitConvo } = chat;
  const [launch, setLaunch] = useState(false);
  const [heroHover, setHeroHover] = useState(false);
  const hero = useRef<HTMLElement>(null);
  const thread = useRef<HTMLDivElement>(null);

  /* ------------------------------------------------- Vyom follows the chat */
  const { viewModelInstance, binder, requestSlotSync, measureSlot, manualSlots, setSlotManual } = useVyom();
  const vmi = useRef(viewModelInstance);
  vmi.current = viewModelInstance;
  const bind = useRef(binder);
  bind.current = binder;

  // Where his anchor is: the hero, or the row that holds him in the thread.
  const owner = convo ? (vyomOwner(messages, thinking) ?? '__typing__') : 'hero';
  // The newest line of his whose text may show. A line is pending until he
  // has reached its seat, so the text appears where he already stands.
  const [revealed, setRevealed] = useState(0);
  // Where he was last actually sent — written only once the move has gone
  // out, so a cancelled run leaves it alone.
  const applied = useRef('hero');
  // The scroll hook is muted while a walk is in flight: the thread pins to
  // the bottom as a line lands, and a parked-position write from that scroll
  // would snap him mid-walk. Only the walk moves him between lines.
  const walkingUntil = useRef(0);
  /*
   * The chat opening: where he stood in the hero, read before anything moves.
   *
   * The `learn` anchor leaves the hero for the thread as the chat mounts, and
   * the next slot sync would carry his parked position straight to it — a
   * jump, before the glide could start from where he was. So, in the same
   * commit and ahead of that sync, his position is taken and the slot held
   * (manual) until the glide has landed.
   */
  const enterFrom = useRef<{ x: number; y: number } | null>(null);
  const heldLearn = useRef(false);
  const releaseLearn = useCallback(() => {
    if (!heldLearn.current) return;
    heldLearn.current = false;
    setSlotManual('learn', false);
  }, [setSlotManual]);
  useLayoutEffect(() => {
    if (!convo || applied.current !== 'hero') return;
    const x = bind.current?.getNumber('refPosX');
    const y = bind.current?.getNumber('refPosY');
    enterFrom.current = x != null && y != null ? { x, y } : null;
    if (!manualSlots.learn) {
      heldLearn.current = true;
      setSlotManual('learn', true);
    }
    // Only the opening is caught here; later changes go through the effect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [convo]);
  useEffect(() => releaseLearn, [releaseLearn]);

  // The running size ramp, so a new one (or leaving the page) stops it.
  const stopScale = useRef(() => {});
  useEffect(() => () => stopScale.current(), []);
  /** Eases his `scale` to a size. */
  const rampScale = useCallback((to: number, ms = SCALE_MS, ease = smoothstep) => {
    stopScale.current();
    const from = vmi.current?.number('scale')?.value ?? FULL_SCALE;
    if (from === to) return;
    stopScale.current = tween(ms, ease, (e) => {
      const n = vmi.current?.number('scale');
      if (n) n.value = from + (to - from) * e;
    });
  }, []);

  useEffect(() => {
    const from = applied.current;
    if (from === owner) return;
    let alive = true;
    const fire = (name: string) => triggerWhenIdle(() => vmi.current, name, { shouldContinue: () => alive });
    const isBusy = () => vmi.current?.boolean('actionPlaying')?.value === true;
    const stillAlive = () => alive;
    // The `learn` slot is his seat: once the page has stopped moving, its
    // anchor is synced, and the move trigger follows a frame later.
    const seatThenMove = async (settle: () => Promise<unknown>) => {
      await settle();
      if (!alive) return false;
      requestSlotSync();
      await nextFrame();
      if (!alive) return false;
      await fire('moveToPoint');
      return true;
    };
    // The hero and the thread slide in and out; a seat inside either is only
    // measured once that element has come to rest.
    const atRest = (el: HTMLElement | null) =>
      waitFor(() => !el || getComputedStyle(el).transform === 'none', stillAlive, SLIDE_MAX_MS);
    /**
     * Where the `learn` seat will be once the thread has stopped sliding: its
     * anchor now, less the thread's own transform, which is still at its
     * starting offset on the first frame.
     */
    const restingSeat = () => {
      const seat = measureSlot('learn');
      const el = thread.current;
      if (!seat || !el) return seat;
      const t = getComputedStyle(el).transform;
      const m = t && t !== 'none' ? new DOMMatrixReadOnly(t) : null;
      return m ? { x: seat.x - m.m41, y: seat.y - m.m42 } : seat;
    };
    let stopGlide = () => {};
    let glided = false;
    walkingUntil.current = Infinity;
    void (async () => {
      if (from === 'hero') {
        // Into the chat, on the frame the thread starts to slide in: he
        // glides to where his seat will be once it has come to rest, and
        // shrinks to the chat size on the way, both on the thread's own
        // curve, so he and the page land together. The glide writes his
        // parked position directly (as the scroll hook does) rather than
        // walking, since a walk cannot be timed to the page.
        await nextFrame();
        if (!alive) return;
        const seat = restingSeat();
        // Where he stood before the chat mounted; failing that (a re-run
        // mid-glide), wherever he is now.
        const from = enterFrom.current ?? { x: bind.current?.getNumber('refPosX'), y: bind.current?.getNumber('refPosY') };
        enterFrom.current = null;
        if (seat && from.x != null && from.y != null) {
          const fx = from.x;
          const fy = from.y;
          rampScale(CHAT_SCALE, ENTER_MS, ENTER_EASE);
          stopGlide = tween(ENTER_MS, ENTER_EASE, (e) => {
            const rx = vmi.current?.number('refPosX');
            const ry = vmi.current?.number('refPosY');
            if (rx) rx.value = fx + (seat.x - fx) * e;
            if (ry) ry.value = fy + (seat.y - fy) * e;
          });
          walkingUntil.current = performance.now() + ENTER_MS;
          // The slot numbers catch up once the thread is still, so the next
          // walk starts from the seat he is standing on.
          await Promise.all([atRest(thread.current), sleep(ENTER_MS)]);
          if (!alive) return;
          releaseLearn();
          requestSlotSync();
          glided = true;
        } else {
          // No seat or position to glide from yet: the walk, after the slide.
          releaseLearn();
          rampScale(CHAT_SCALE);
          if (!(await seatThenMove(() => atRest(thread.current)))) return;
        }
      } else if (owner === 'hero') {
        // Home: full size first, then the walk. The scale-up trigger raises
        // the busy flag and drops it, so it is waited out — sent together,
        // the move is lost — and the hero has slid back into place by the
        // time it has.
        rampScale(FULL_SCALE);
        await fire('scaleFull');
        await waitWhileBusy(isBusy, stillAlive);
        if (!alive) return;
        if (!(await seatThenMove(() => atRest(hero.current)))) return;
      } else if (!(await seatThenMove(() => sleep(ROW_IN_MS)))) {
        return;
      }
      applied.current = owner;
      // A glide has already landed by now; a walk is still under way.
      walkingUntil.current = performance.now() + (glided ? 0 : WALK_MS);
      // His line's text follows him in: it shows once he has had time to
      // reach the seat beside it.
      const id = owner.startsWith('m') ? Number(owner.slice(1)) : 0;
      if (id) {
        await sleep(glided ? 0 : from === 'hero' ? ARRIVE_FROM_HERO_MS : ARRIVE_MS);
        if (!alive) return;
        setRevealed((r) => Math.max(r, id));
      }
    })();
    return () => {
      alive = false;
      stopGlide();
      releaseLearn();
      walkingUntil.current = 0;
    };
  }, [owner, requestSlotSync, measureSlot, rampScale, releaseLearn]);

  /**
   * The thread scrolled: his seat moved under him. He is hooked to it through
   * the artboard's own reference position — `refPosX` / `refPosY` are where
   * he is parked — rather than walked, so he tracks the line frame for frame,
   * and sticks at the thread's top or bottom edge once the line has left.
   * Muted while a walk is in flight.
   */
  const onThreadScroll = useCallback((el: HTMLElement) => {
    if (applied.current === 'hero' || performance.now() < walkingUntil.current) return;
    const seat = measureSlot('learn');
    if (!seat || !bind.current) return;
    // Sticky: clamped to the thread's window, so he never scrolls out of it.
    const box = el.getBoundingClientRect();
    const y = Math.min(Math.max(seat.y, box.top + STICK_TOP_PX), box.bottom - STICK_BOTTOM_PX);
    bind.current.setNumber('refPosX', seat.x);
    bind.current.setNumber('refPosY', y);
  }, [measureSlot]);

  /* ------------------------------------------------------------- actions */
  const openLesson = (id: string) => {
    // Back to full size before the walk to the centre — the lesson's own
    // sequence waits for the artboard to be free before it sends him.
    if (owner !== 'hero') {
      rampScale(FULL_SCALE);
      void triggerWhenIdle(() => vmi.current, 'scaleFull');
    }
    onOpenLesson(id);
  };

  // A closed chat starts the next one from nothing pending.
  useEffect(() => {
    if (!convo) setRevealed(0);
  }, [convo]);

  // The hero's "Open my journey": rings race, the page drops away, then the
  // journey opens.
  const launchJourney = () => {
    if (launch || disabled) return;
    setLaunch(true);
    window.setTimeout(() => {
      onOpenJourney();
      setLaunch(false);
    }, LAUNCH_MS);
  };

  return (
    <div className="home" data-convo={convo} data-launch={launch}>
      {/* The rail: the design's collapsed history column, which on the home
          page is the app's navigation. Logo, the three sections, profile. */}
      <nav className="home__rail" aria-label="Sections">
        <span className="home__rail-logo">
          <img src={ASSET.logo} alt="Byjus.AI" />
        </span>
        <span className="home__rail-rule" aria-hidden="true" />
        <div className="home__rail-items">
          <button type="button" className="home__rail-item" title="Goals" aria-label="Goals" onClick={onOpenGoal} disabled={disabled}>
            <i className="ti ti-target" />
          </button>
          <button type="button" className="home__rail-item" title="Chapters" aria-label="Chapters" onClick={onOpenJourney} disabled={disabled}>
            <i className="ti ti-map-2" />
          </button>
          <button type="button" className="home__rail-item" title="Practice" aria-label="Practice" onClick={onOpenChallenges} disabled={disabled}>
            <i className="ti ti-trophy" />
          </button>
          <span className="home__rail-rule home__rail-rule--inner" aria-hidden="true" />
          <button type="button" className="home__rail-item home__rail-item--profile" title="Profile · replay onboarding" aria-label="Profile, replays the onboarding" onClick={onOpenOnboarding} disabled={disabled}>
            <img src="/home/aarav-avatar.png" alt="" />
          </button>
        </div>
      </nav>

      <div className="home__main">
        {/* Floating chrome: the goal and the counters slide up out of the way
            when the chat opens, and the chat's close button takes the corner. */}
        <header className="home__chrome">
          <div className="home__widgets">
            <RotatingGoals />
            <div className="home__stats">
              <span className="home__stat" title="Experience points">
                <i className="ti ti-star-filled home__stat-star" />
                {STATS.stars.toLocaleString('en-IN')}
              </span>
              <span className="home__stat-divide" aria-hidden="true" />
              <span className="home__stat" title="Energy orbs">
                <span className="home__orb" aria-hidden="true" />
                {STATS.orbs}
              </span>
              {/* Phones only: the rail is hidden there and the profile moves
                  up into the chrome, as in the design. */}
              <span className="home__avatar">
                <img src="/home/aarav-avatar.png" alt={studentName} />
                <i className="ti ti-chevron-down" />
              </span>
            </div>
          </div>
          {convo && (
            <button type="button" className="home__close" title="Close conversation" aria-label="Close conversation" onClick={exitConvo}>
              <i className="ti ti-x" />
            </button>
          )}
        </header>

        <div className="home__stage">
          <main className="home__hero" aria-hidden={convo} ref={hero}>
            <div className="home__mascot-wrap">
              {/* Vyom's place when the chat is closed. Both slots are anchored
                  here: the artboard reads `chatposX/Y` as well as
                  `learnWindowX/Y`, and a slot left unanchored keeps the file's
                  own default. With the chat open, `learn` moves to his newest
                  line in the thread. */}
              <span
                className="home__mascot"
                role="button"
                tabIndex={convo ? -1 : 0}
                title="Open my journey"
                aria-label="Open my journey"
                onClick={launchJourney}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter' && e.key !== ' ') return;
                  e.preventDefault();
                  launchJourney();
                }}
                onMouseEnter={() => setHeroHover(true)}
                onMouseLeave={() => setHeroHover(false)}
              >
                {!convo && <VyomAnchor slot="learn" x="50%" y="50%" />}
                <VyomAnchor slot="chat" x="50%" y="50%" />
                <span className="home__journey-tip" data-on={heroHover && !launch} aria-hidden="true">
                  <i className="ti ti-planet" />
                  Open my journey
                </span>
              </span>
            </div>

            <div className="home__hero-copy">
              <h1 className="home__greeting">Hi {studentName}! 👋</h1>
              <p className="home__sub">Pick up where you left off — or ask me anything below.</p>

              <section className="home__resume" aria-labelledby="home-resume">
                <h2 className="home__label" id="home-resume">
                  Pick up where you left off
                </h2>
                {LESSONS.map((lesson) => (
                  <ResumeTile key={lesson.id} lesson={lesson} onOpen={openLesson} disabled={disabled} />
                ))}
              </section>
            </div>
          </main>

          <div className="home__thread" aria-hidden={!convo} ref={thread}>
            <ChatThread
              chat={chat}
              onResume={() => openLesson(LESSONS[0].id)}
              revealedThrough={revealed}
              onScroll={onThreadScroll}
            />
          </div>
        </div>

        <footer className="home__foot">
          <Composer chat={chat} disabled={disabled} />
        </footer>
      </div>
    </div>
  );
}

interface ResumeTileProps {
  lesson: LessonCard;
  onOpen: (lessonId: string) => void;
  disabled: boolean;
}

function ResumeTile({ lesson, onOpen, disabled }: ResumeTileProps) {
  return (
    <button
      type="button"
      className="resume"
      onClick={() => onOpen(lesson.id)}
      disabled={disabled}
    >
      <span className="resume__icon" aria-hidden="true">
        <i className={`ti ti-${lesson.icon}`} />
      </span>
      <span className="resume__text">
        <span className="resume__chapter">{lesson.chapter}</span>
        <span className="resume__title">{lesson.title}</span>
      </span>
      <span className="resume__go" aria-hidden="true">
        <i className="ti ti-player-play-filled" />
      </span>
    </button>
  );
}
