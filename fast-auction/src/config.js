// Быстрый режим: активные лоты этих 20 приоритетных предметов.
// Полный каталог и историю по-прежнему обновляет collect.py каждые 5 минут.
export const ALARM_MS = 20_000;
export const PACE_MS = 500;       // пауза между запросами к EXBO
export const RELOAD_EVERY = 15;   // 15 тиков ≈ 5 минут: перечитать полный JSON
export const FAST_IDS = [
  "4lrn", "q1lk", "y5jk", "4l7p", "51l0",
  "7z77", "49zn", "5rwq", "j3p6", "zy32",
  "k3rv", "yq3o", "y5w3", "q10k", "qoq6",
  "4lkp", "g34p", "gyg5", "jky6", "w4no",
];
