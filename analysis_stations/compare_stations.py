#!/usr/bin/env python3
"""Compare Open-Meteo reanalysis (ERA5, ERA5-Land) with GHCN-Daily stations.

For each station the reanalysis is read at the station coordinates, so the
comparison measures the data source the tool uses, not the field-to-station
distance. Metrics: daily Tmax/Tmin bias, MAE, RMSE and Pearson r; seasonal
growing degree days (GDD, base 10 C, same formula as the tool) and seasonal
precipitation, both on days where station and reanalysis are present.

Standard library only. Usage:  python3 -I compare_stations.py  (writes ./out/)
"""
import csv, io, json, math, os, sys, time, urllib.request, urllib.parse
from datetime import date, timedelta

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "out")
RAW = os.path.join(HERE, "raw")
os.makedirs(OUT, exist_ok=True); os.makedirs(RAW, exist_ok=True)

# field: (station id, station name, lat, lon, hemisphere)
SITES = {
    "Colchagua": ("CI000085629", "Curico", -34.967, -71.233, "S"),
    "Agrelo":    ("AR000087418", "Mendoza Aero", -32.833, -68.783, "S"),
    "Oakville":  ("USC00046074", "Napa State Hospital", 38.2777, -122.2647, "N"),
}
# Three complete growing seasons covered by every station record.
SEASONS = {
    "S": [(date(y, 9, 1), date(y + 1, 4, 30), f"{y}-{str(y+1)[2:]}") for y in (2022, 2023, 2024)],
    "N": [(date(y, 3, 1), date(y, 10, 31), str(y)) for y in (2023, 2024, 2025)],
}
MODELS = ["era5", "era5_land"]
BASE = 10.0


def fetch(url, cache):
    path = os.path.join(RAW, cache)
    if not os.path.exists(path):
        req = urllib.request.Request(url, headers={"User-Agent": "research-script"})
        for attempt in range(4):
            try:
                with urllib.request.urlopen(req, timeout=120) as r:
                    data = r.read()
                break
            except Exception as e:  # noqa: BLE001
                if attempt == 3:
                    raise
                time.sleep(5 * (attempt + 1))
        with open(path, "wb") as f:
            f.write(data)
    with open(path, "rb") as f:
        return f.read().decode("utf-8")


def station_series(sid, start, end):
    q = urllib.parse.urlencode({
        "dataset": "daily-summaries", "stations": sid, "startDate": start.isoformat(),
        "endDate": end.isoformat(), "dataTypes": "TMAX,TMIN,PRCP", "units": "metric",
        "format": "csv"})
    txt = fetch("https://www.ncei.noaa.gov/access/services/data/v1?" + q, f"ghcn_{sid}.csv")
    out = {}
    for row in csv.DictReader(io.StringIO(txt)):
        d = date.fromisoformat(row["DATE"])
        rec = {}
        for k in ("TMAX", "TMIN", "PRCP"):
            v = (row.get(k) or "").strip()
            rec[k] = float(v) if v not in ("",) else None
        out[d] = rec
    return out


def reanalysis_series(lat, lon, start, end, model):
    q = urllib.parse.urlencode({
        "latitude": lat, "longitude": lon, "start_date": start.isoformat(),
        "end_date": end.isoformat(), "daily": "temperature_2m_max,temperature_2m_min,precipitation_sum",
        "models": model, "timezone": "auto"})
    js = json.loads(fetch("https://archive-api.open-meteo.com/v1/archive?" + q,
                          f"om_{model}_{lat}_{lon}.json"))
    dd = js["daily"]; out = {}
    for i, t in enumerate(dd["time"]):
        out[date.fromisoformat(t)] = {"TMAX": dd["temperature_2m_max"][i],
                                      "TMIN": dd["temperature_2m_min"][i],
                                      "PRCP": dd["precipitation_sum"][i]}
    return out, js.get("elevation")


def stats(pairs):
    n = len(pairs)
    if n < 3:
        return dict(n=n, bias=None, mae=None, rmse=None, r=None)
    d = [b - a for a, b in pairs]  # reanalysis minus station
    bias = sum(d) / n
    mae = sum(abs(x) for x in d) / n
    rmse = math.sqrt(sum(x * x for x in d) / n)
    ma = sum(a for a, _ in pairs) / n; mb = sum(b for _, b in pairs) / n
    sa = math.sqrt(sum((a - ma) ** 2 for a, _ in pairs)); sb = math.sqrt(sum((b - mb) ** 2 for _, b in pairs))
    r = sum((a - ma) * (b - mb) for a, b in pairs) / (sa * sb) if sa and sb else None
    return dict(n=n, bias=bias, mae=mae, rmse=rmse, r=r)


def gdd(tx, tn):
    return max(0.0, (tx + tn) / 2.0 - BASE)


def days(a, b):
    d = a
    while d <= b:
        yield d
        d += timedelta(days=1)


def main():
    daily_rows, season_rows = [], []
    for field, (sid, sname, lat, lon, hemi) in SITES.items():
        seasons = SEASONS[hemi]
        start, end = seasons[0][0], seasons[-1][1]
        st = station_series(sid, start, end)
        for model in MODELS:
            ra, elev = reanalysis_series(lat, lon, start, end, model)
            for var in ("TMAX", "TMIN"):
                pairs = []
                for s0, s1, _ in seasons:
                    for d in days(s0, s1):
                        a = st.get(d, {}).get(var); b = ra.get(d, {}).get(var)
                        if a is not None and b is not None:
                            pairs.append((a, b))
                daily_rows.append(dict(field=field, station=sname, station_id=sid, model=model,
                                       variable=var, grid_elevation_m=elev, **stats(pairs)))
            for s0, s1, lab in seasons:
                nd = (s1 - s0).days + 1
                g_st = g_ra = p_st = p_ra = 0.0; n_t = n_p = 0
                for d in days(s0, s1):
                    a = st.get(d, {}); b = ra.get(d, {})
                    if None not in (a.get("TMAX"), a.get("TMIN"), b.get("TMAX"), b.get("TMIN")):
                        g_st += gdd(a["TMAX"], a["TMIN"]); g_ra += gdd(b["TMAX"], b["TMIN"]); n_t += 1
                    if a.get("PRCP") is not None and b.get("PRCP") is not None:
                        p_st += a["PRCP"]; p_ra += b["PRCP"]; n_p += 1
                season_rows.append(dict(
                    field=field, station=sname, model=model, season=lab, season_days=nd,
                    temp_days=n_t, temp_coverage=round(n_t / nd, 3),
                    gdd_station=round(g_st, 1), gdd_reanalysis=round(g_ra, 1),
                    gdd_diff_pct=round(100 * (g_ra - g_st) / g_st, 1) if g_st else None,
                    prcp_days=n_p, prcp_station_mm=round(p_st, 1), prcp_reanalysis_mm=round(p_ra, 1)))
    pooled = []
    for field in SITES:
        for model in MODELS:
            rs = [r for r in season_rows if r["field"] == field and r["model"] == model]
            gs = sum(r["gdd_station"] for r in rs); gr = sum(r["gdd_reanalysis"] for r in rs)
            nt = sum(r["temp_days"] for r in rs); nd = sum(r["season_days"] for r in rs)
            pooled.append(dict(field=field, station=rs[0]["station"], model=model, common_days=nt,
                               season_days=nd, coverage=round(nt / nd, 3),
                               gdd_per_day_station=round(gs / nt, 2), gdd_per_day_reanalysis=round(gr / nt, 2),
                               gdd_diff_pct=round(100 * (gr - gs) / gs, 1),
                               season_diffs_pct=" / ".join(str(r["gdd_diff_pct"]) for r in rs)))
    # GHCN precipitation at the two southern stations misses most wet days (checked by
    # month); it is kept in seasonal_gdd_precip.csv but not used.
    for name, rows in (("daily_temperature_metrics.csv", daily_rows), ("seasonal_gdd_precip.csv", season_rows),
                       ("pooled_gdd.csv", pooled)):
        with open(os.path.join(OUT, name), "w", newline="") as f:
            w = csv.DictWriter(f, fieldnames=list(rows[0].keys())); w.writeheader()
            for r in rows:
                w.writerow({k: (round(v, 3) if isinstance(v, float) else v) for k, v in r.items()})
    print(json.dumps({"daily": daily_rows, "seasons": season_rows}, indent=1, default=str))


if __name__ == "__main__":
    sys.exit(main())
