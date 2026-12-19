# SWEAT — Athletic Performance Scoring System

**Created by [ngpnduy](https://github.com/ngpnduy).**

## 1. Overview

**Sweat** is a unit for a *Cumulative Athletic Performance Score*. It exists to put results on one scale, so people doing different sports can be compared fairly.

The system is built on three factors:

- **Distance** — how far the activity went.
- **Speed** — how fast it was done.
- **Terrain Difficulty** — how hard the ground was.

The first version supports Walking and Running. It is designed to extend to Cycling, Swimming, Hiking and other sports later.

## 2. General formula

$$
\boxed{
\text{Sweat}
=
D\times W_s
\times\left(\frac{V}{V_s}\right)^\alpha
\times F_g
}
$$

The terrain difficulty factor is:

$$
\boxed{
F_g=1+\lambda\frac{H}{1000D}
}
$$

Substituting into the general formula:

$$
\boxed{
\text{Sweat}
=
D\times W_s
\times\left(\frac{V}{V_s}\right)^\alpha
\times\left(1+\lambda\frac{H}{1000D}\right)
}
$$

### 2.1. Symbols

| Symbol | Name | Meaning | Unit |
|---|---|---|---|
| $\text{Sweat}$ | Performance Score | Total performance score of the activity | Sweat |
| $D$ | Distance | Distance covered | km |
| $T$ | Moving Time | Time actually spent moving | min |
| $V$ | Average Speed | Average speed of the activity | km/h |
| $P$ | Average Pace | Average time to cover 1 km | min/km |
| $W_s$ | Sport Weight | Base points per kilometre at the reference speed | Sweat/km |
| $V_s$ | Reference Speed | Reference speed for each sport | km/h |
| $\alpha$ | Speed Exponent | How strongly speed affects the score | Dimensionless |
| $F_g$ | Terrain Difficulty Factor | Adjustment for terrain difficulty | Dimensionless |
| $H$ | Total Elevation Gain | Total height climbed during the activity | m |
| $\lambda$ | Elevation Weight | How strongly terrain affects the score | Dimensionless |
| $s$ | Sport Type | Kind of sport | Walking, Running, … |

Speed and pace convert as follows:

$$
V=\frac{60D}{T}
$$

$$
P=\frac{T}{D}=\frac{60}{V}
$$

### 2.2. Initial values

| Parameter | Walking | Running |
|---|---:|---:|
| Sport Weight $W_s$ | 1 | 2 |
| Reference Speed $V_s$ | 5 km/h | 10 km/h |
| Reference Pace $P_s$ | 12:00/km | 6:00/km |
| Speed Exponent $\alpha$ | 1.0 | 1.0 |
| Elevation Weight $\lambda$ | 10 | 10 |
| Terrain Difficulty Factor $F_g$ | $1+10\frac{H}{1000D}$ | $1+10\frac{H}{1000D}$ |
| Default Terrain Factor | 1.0 | 1.0 |

These values set two baseline conversions:

- **1 km walked at 12:00/km on flat ground = 1 Sweat.**
- **1 km run at 6:00/km on flat ground = 2 Sweat.**

The coefficients are design parameters of the system and should be tuned against real data.

## 3. Formula for each sport

### 3.1. Walking

$$
\text{Sweat}_{walk}
=
D\times1\times
\left(\frac{V}{5}\right)^1
\times F_g
$$

Simplified:

$$
\boxed{
\text{Sweat}_{walk}=\frac{DV}{5}\times F_g
}
$$

### 3.2. Running

$$
\text{Sweat}_{run}
=
D\times2\times
\left(\frac{V}{10}\right)^1
\times F_g
$$

Simplified:

$$
\boxed{
\text{Sweat}_{run}=\frac{DV}{5}\times F_g
}
$$

### 3.3. Unified formula

With the initial values above, Walking and Running share one formula.

**By speed:**

$$
\boxed{
\text{Sweat}=
\frac{DV}{5}
\left(1+\frac{H}{100D}\right)
}
$$

**By pace:**

$$
\boxed{
\text{Sweat}=
\frac{12D}{P}
\left(1+\frac{H}{100D}\right)
}
$$

**By distance and time:**

$$
\boxed{
\text{Sweat}=
\frac{12D^2}{T}
\left(1+\frac{H}{100D}\right)
}
$$

Using one formula for both removes any reason to relabel a walk as a run to earn more points when the actual effort is the same.

## 4. Coefficient analysis

### 4.1. Sport Weight — $W_s$

Converts results from different sports into the same Sweat unit.

| Sport | $W_s$ | Reference Speed | Sweat/km at reference speed |
|---|---:|---:|---:|
| Walking | 1 | 5 km/h | 1 |
| Running | 2 | 10 km/h | 2 |

When more sports are added, each gets its own parameter set to reflect what performance means in that sport.

### 4.2. Speed Exponent — $\alpha$

Sets how much speed affects the score.

$$
\text{Sweat}\propto D\times V^\alpha
$$

| $\alpha$ | Behaviour |
|---:|---|
| 0 | Distance only |
| 0.25 | Strongly favours distance |
| 0.50 | Favours distance |
| 0.75 | Balanced, leaning towards distance |
| **1.00** | **Distance and speed have equal proportional weight** |
| 1.25 | Favours speed |
| 1.50 | Strongly favours speed |
| 2.00 | Score scales with the square of speed at a fixed distance |

With $\alpha=1$ on flat ground, the system has three properties:

- Same speed, double the distance → double the score.
- Same distance, double the speed → double the score.
- Same time, double the speed → four times the score.

### 4.3. Terrain Difficulty Factor — $F_g$

Adjusts the score by the total height climbed during the activity.

$$
F_g=1+\lambda\frac{H}{1000D}
$$

With $\lambda=10$:

| Distance | Elevation Gain | $F_g$ | Bonus |
|---|---:|---:|---:|
| 5 km | 0 m | 1.00 | 0% |
| 5 km | 25 m | 1.05 | 5% |
| 5 km | 50 m | 1.10 | 10% |
| 5 km | 100 m | 1.20 | 20% |
| 5 km | 150 m | 1.30 | 30% |
| 5 km | 200 m | 1.40 | 40% |
| 5 km | 300 m | 1.60 | 60% |

When the activity is on flat ground, or there is no reliable elevation data, the system uses $F_g=1$.

## 5. Worked examples

### 5.1. Flat ground

| Sport | Distance | Pace | Moving Time | Sweat |
|---|---:|---:|---:|---:|
| Walking | 5 km | 15:00 | 75 min | 4.00 |
| Walking | 5 km | 12:00 | 60 min | 5.00 |
| Walking | 5 km | 10:00 | 50 min | 6.00 |
| Running | 5 km | 8:00 | 40 min | 7.50 |
| Running | 5 km | 7:00 | 35 min | 8.57 |
| Running | 5 km | 6:00 | 30 min | 10.00 |
| Running | 5 km | 5:00 | 25 min | 12.00 |
| Running | 5 km | 4:00 | 20 min | 15.00 |
| Running | 10 km | 8:00 | 80 min | 15.00 |
| Running | 10 km | 6:00 | 60 min | 20.00 |
| Running | 10 km | 5:00 | 50 min | 24.00 |
| Running | 10 km | 4:00 | 40 min | 30.00 |

### 5.2. Different terrain

| Sport | Distance | Pace | Elevation Gain | $F_g$ | Sweat |
|---|---:|---:|---:|---:|---:|
| Walking | 5 km | 12:00 | 0 m | 1.00 | 5.00 |
| Walking | 5 km | 12:00 | 100 m | 1.20 | 6.00 |
| Walking | 5 km | 12:00 | 200 m | 1.40 | 7.00 |
| Running | 5 km | 6:00 | 0 m | 1.00 | 10.00 |
| Running | 5 km | 6:00 | 100 m | 1.20 | 12.00 |
| Running | 5 km | 6:00 | 200 m | 1.40 | 14.00 |
| Running | 5 km | 6:00 | 300 m | 1.60 | 16.00 |

## 6. Weekly Scoring System

A user's weekly score is the sum of the scores of all valid activities in that week.

$$
\boxed{
\text{Sweat}_{week}
=
\sum_{i=1}^{n}
D_iW_{s_i}
\left(\frac{V_i}{V_{s_i}}\right)^{\alpha_{s_i}}
F_{g_i}
}
$$

For the current two sports, Walking and Running:

$$
\boxed{
\text{Sweat}_{week}
=
\sum_{i=1}^{n}
\frac{12D_i^2}{T_i}
\left(1+\frac{H_i}{100D_i}\right)
}
$$

### Weekly Goal

The proposed default goal is **30 Sweat/week**.

| Activity | Pace | Weekly distance needed on flat ground |
|---|---:|---:|
| Walking | 15:00 | 37.5 km |
| Walking | 12:00 | 30 km |
| Walking | 10:00 | 25 km |
| Running | 8:00 | 20 km |
| Running | 7:00 | 17.5 km |
| Running | 6:00 | 15 km |
| Running | 5:00 | 12.5 km |
| Running | 4:00 | 10 km |

Progress towards the goal:

$$
Progress=\frac{\text{Sweat}_{week}}{\text{Weekly Goal}}\times100\%
$$

30 Sweat is a proposed gamification target, not a health recommendation.

---

## 7. Related research and references

### 7.1. World Athletics Scoring Tables of Athletics (2025)

**Organisation:** World Athletics  
**Document:** [World Athletics Scoring Tables of Athletics — 2025 Edition](https://worldathletics.org/download/download?filename=b3a75258-100e-4915-9eac-7c7760e775a0.pdf&urlslug=World+Athletics+Scoring+Tables+of+Athletics)

### Summary

World Athletics converts results from many different athletics events onto one points scale. The points are designed so equal scores represent equivalent performances across events. [World Athletics](https://worldathletics.org/download/download?filename=b3a75258-100e-4915-9eac-7c7760e775a0.pdf&urlslug=World+Athletics+Scoring+Tables+of+Athletics#page=4)

### Relevance to Sweat

- Normalising performance across sports.
- Building one shared points unit.
- Comparing activities with different characteristics.
- A reference point for choosing $W_s$ and $V_s$.

This is the closest existing reference to the app's goal of **Athletic Performance Scoring**.

### 7.2. Riegel (1981) — Athletic Records and Human Endurance

**Author:** Peter S. Riegel  
**Journal:** American Scientist, 69(3), 285–290.

### Summary

Riegel proposed a power-law model linking distance and finishing time in endurance sports.

$$
T_2=T_1\left(\frac{D_2}{D_1}\right)^k
$$

Here $k$ is usually taken as about 1.06 when predicting running times.

### Relevance to Sweat

- Uses a power function to model athletic performance.
- Considers distance and finishing time together.
- Offers guidance for choosing the coefficient $\alpha$.

Note that Riegel's exponent $k$ and Sweat's $\alpha$ mean different things mathematically.

### 7.3. Vickers & Vertosick (2016) — An Empirical Study of Race Times in Recreational Endurance Runners

**Journal:** BMC Sports Science, Medicine and Rehabilitation, 8, 26.  
**DOI:** [10.1186/s13102-016-0052-y](https://doi.org/10.1186/s13102-016-0052-y)

### Summary

The study tested how well race times can be predicted for recreational runners, and checked Riegel's formula against real data.

Findings:

- Riegel's formula works reasonably well up to the half marathon.
- For the marathon, it predicted finishing times at least 10 minutes faster than actual for half of the runners studied. [PubMed](https://pubmed.ncbi.nlm.nih.gov/27570626/)

### Relevance to Sweat

- Shows the formula needs testing on everyday users.
- Gives a basis for studying distance-dependent adjustments.
- Suggests one fixed parameter set may not suit every distance.

### 7.4. Minetti et al. (2002) — Energy Cost of Walking and Running at Extreme Uphill and Downhill Slopes

**Journal:** Journal of Applied Physiology, 93(3), 1039–1046.  
**DOI:** [10.1152/japplphysiol.01177.2001](https://doi.org/10.1152/japplphysiol.01177.2001)

### Summary

An experiment with 10 runners measuring the energy cost of walking and running on a treadmill at gradients from −45% to +45%, across several speeds.

Energy cost changed with gradient and had a non-linear relationship with terrain. [PubMed](https://pubmed.ncbi.nlm.nih.gov/12183501/)

### Relevance to Sweat

- A basis for accounting for terrain.
- Supports the idea of a Terrain Difficulty Factor.
- A reference for building a Grade-Adjusted Pace model in the future.

This study does not validate the linear $F_g$ formula or the value $\lambda=10$ proposed for Sweat.

### 7.5. Hall et al. (2004) — Energy Expenditure of Walking and Running: Comparison with Prediction Equations

**Journal:** Medicine & Science in Sports & Exercise, 36(12), 2128–2134.  
**DOI:** [10.1249/01.MSS.0000147584.87788.0E](https://doi.org/10.1249/01.MSS.0000147584.87788.0E)

### Summary

The study compared energy spent walking and running the same 1,600 m distance, with 24 participants.

| Setting | Walking | Running |
|---|---:|---:|
| Treadmill | 340 kJ | 481 kJ |
| Track | 334 kJ | 480 kJ |

Running used more energy than walking in every condition tested. [PubMed](https://pubmed.ncbi.nlm.nih.gov/15570150/)

### Relevance to Sweat

- Background on the physiological difference between Walking and Running.
- Supports treating each sport's characteristics separately when designing the score.

This is an energy-expenditure study, so it cannot directly justify a 2:1 points ratio between Running and Walking.

---

## 8. Summary of evidence and design parameters

| Component | Reference | Status |
|---|---|---|
| Cross-event performance normalisation | World Athletics (2025) | Used in practice |
| Distance–time relationship | Riegel (1981) | Research-based |
| Power-law model | Riegel (1981), Vickers & Vertosick (2016) | Has references |
| Effect of gradient | Minetti et al. (2002) | Studied experimentally |
| Difference between Walking and Running | Hall et al. (2004) | Studied experimentally (energy) |
| $W_{walk}=1,\ W_{run}=2$ | Normalisation convention | Proposed |
| $V_{walk}=5,\ V_{run}=10$ | Reference speeds | Proposed |
| $\alpha=1$ | Balances distance and speed | Proposed |
| $\lambda=10$ | Weight of elevation | Proposed |
| Weekly Goal = 30 Sweat | Gamification | Proposed |
| Full Sweat formula | Built from the ideas above | Needs real-world testing |

## 9. Known limitations

Before the system is used for real, a few issues need solving:

- **Activity splitting:** splitting one activity with varying speeds into several separate activities can raise the total score.
- **GPS accuracy:** GPS error can noticeably change the score, especially since speed carries a lot of weight.
- **Elevation accuracy:** total elevation gain can be noisy or recorded differently between devices.
- **Terrain modelling:** the current formula does not distinguish climbing, descending, or how gradient is spread along the route.
- **Parameter calibration:** the coefficients need testing on real data to judge how fair they are across groups of users.

---

**Final proposed formula, Sweat v1.0:**

$$
\boxed{
\text{Sweat}=
\frac{12D^2}{T}
\left(1+\frac{H}{100D}\right)
}
$$

This formula is a performance-scoring model proposed specifically for this app, informed by existing research and scoring systems. The formula and its initial coefficients still need validation before they can be treated as a scientifically validated measure of performance.

---

## In this app

The leaderboard uses the v1.0 formula with three settings changed, to suit a small group of friends:

| Setting | v1.0 | This app | Why |
|---|---:|---:|---|
| Elevation Weight $\lambda$ | 10 | **5** | Elevation gain is noisy and differs between devices (§9), so hills count half as much: 100 m over 5 km adds 10%, not 20%. |
| Maximum average speed | none | **25 km/h** | An activity averaging over 25 km/h scores 0 Sweat. That's faster than anyone runs, so it's a car, bus or bike ride with the watch left on. Speed weighs heavily in Sweat, so one such ride could score many weeks' worth. Its distance and time still count on the Distance and Time tabs. |
| Weekly Goal | 30 Sweat | **20 Sweat** | Where a new room starts. Each group can change it by majority vote in the app. |

So each activity scores:

$$
\boxed{
\text{Sweat}=
\begin{cases}
\dfrac{12D^2}{T}\left(1+\dfrac{H}{200D}\right) & \text{if } \dfrac{60D}{T}\le 25\\[2ex]
0 & \text{otherwise}
\end{cases}
}
$$

20 Sweat is, for example, 10 km of running at pace 6 or 20 km of walking at pace 12 on flat ground.
