# Light Cycles

A fast-paced light-cycle duel for the BUSY Bar's 72x16 front display. Race your neon bike against an AI opponent — both riders leave a glowing trail behind them, and the first to crash into a wall, a trail, or the arena edge loses the round.

## How to Play

Each round starts with a **3-2-1 countdown**, giving you time to read the arena and pre-steer before the bikes begin moving. Once the race starts, the entire display is the arena — no overlays, no distractions.

- **Encoder (turn):** steer your bike left or right relative to its current direction
- **Start:** pause or resume the game
- **OK:** restart a new round after a game over
- **Back:** quit the app

Scores accumulate across rounds and are shown on the game-over and pause screens.

## The status LED

The status LED marks the four moments that change the state of a round, and stays off the rest of the
time. It never blinks while the bikes are moving. Each moment fires a single notification, which the bar
plays as about three quick pulses.

- **Amber** when the 3-2-1 countdown starts, and again when you pause with Start
- **Cyan** when the countdown ends and the race begins, and again when you resume from a pause
- **Red** when a bike crashes and the round ends

## Settings

- **Speed:** adjust how fast both bikes move (1 = slow at ~330 ms per move, 10 = fast at ~150 ms per move)
- **Bike colors:** customize the color of your bike and the AI bike from the app settings screen
