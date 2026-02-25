"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PwaRegister } from "@/components/pwa-register";

const KAABA_LAT = 21.422487;
const KAABA_LON = 39.826206;

type Coordinates = {
  latitude: number;
  longitude: number;
};

type CameraFacing = "environment" | "user";
type IOSPermission = "granted" | "denied";

type IOSDeviceOrientationEvent = typeof DeviceOrientationEvent & {
  requestPermission?: () => Promise<IOSPermission>;
};

type BeforeInstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
};

type WindowWithWebkitAudio = Window & {
  webkitAudioContext?: typeof AudioContext;
};

function normalizeDegrees(value: number) {
  return ((value % 360) + 360) % 360;
}

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max);
}

function shortestAngleDiff(fromDeg: number, toDeg: number) {
  return ((toDeg - fromDeg + 540) % 360) - 180;
}

function toRadians(value: number) {
  return (value * Math.PI) / 180;
}

function toDegrees(value: number) {
  return (value * 180) / Math.PI;
}

function calculateQiblaBearing(latitude: number, longitude: number) {
  const lat1 = toRadians(latitude);
  const lat2 = toRadians(KAABA_LAT);
  const deltaLon = toRadians(KAABA_LON - longitude);

  const y = Math.sin(deltaLon) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(deltaLon);

  return normalizeDegrees(toDegrees(Math.atan2(y, x)));
}

function extractHeading(event: DeviceOrientationEvent): number | null {
  const iosEvent = event as DeviceOrientationEvent & { webkitCompassHeading?: number };

  if (typeof iosEvent.webkitCompassHeading === "number") {
    return normalizeDegrees(iosEvent.webkitCompassHeading);
  }

  if (typeof event.alpha !== "number") {
    return null;
  }

  const screenAngle =
    typeof window !== "undefined"
      ? window.screen?.orientation?.angle ??
        (typeof (window as Window & { orientation?: number }).orientation === "number"
          ? ((window as Window & { orientation?: number }).orientation ?? 0)
          : 0)
      : 0;

  return normalizeDegrees(360 - event.alpha + screenAngle);
}

function FeatureRow({
  enabled,
  label,
}: {
  enabled: boolean;
  label: string;
}) {
  return (
    <li className="flex items-center gap-3 text-sm text-slate-100">
      <span
        className={`inline-flex h-6 w-6 items-center justify-center rounded-full text-xs font-bold ${
          enabled ? "bg-emerald-500 text-white" : "bg-slate-700 text-slate-300"
        }`}
      >
        {enabled ? "OK" : "..."}
      </span>
      <span>{label}</span>
    </li>
  );
}

export default function Home() {
  const [coordinates, setCoordinates] = useState<Coordinates | null>(null);
  const [compassHeading, setCompassHeading] = useState<number | null>(null);
  const [qiblaError, setQiblaError] = useState<string | null>(null);
  const [compassError, setCompassError] = useState<string | null>(null);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [cameraActive, setCameraActive] = useState(false);
  const [cameraFacing, setCameraFacing] = useState<CameraFacing>("environment");
  const [compassActive, setCompassActive] = useState(false);
  const [installPrompt, setInstallPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [installMessage, setInstallMessage] = useState<string | null>(null);
  const [devicePitch, setDevicePitch] = useState(0);
  const [deviceRoll, setDeviceRoll] = useState(0);
  const [audioReady, setAudioReady] = useState(false);

  const orientationHandlerRef = useRef<((event: DeviceOrientationEvent) => void) | null>(null);
  const cameraStreamRef = useRef<MediaStream | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const wasAlignedRef = useRef(false);
  const lastLockFeedbackAtRef = useRef(0);

  const geolocationSupported = typeof window !== "undefined" && "geolocation" in navigator;
  const orientationSupported = typeof window !== "undefined" && "DeviceOrientationEvent" in window;
  const cameraSupported =
    typeof window !== "undefined" &&
    "mediaDevices" in navigator &&
    typeof navigator.mediaDevices?.getUserMedia === "function";
  const isStandalone =
    typeof window !== "undefined" &&
    (window.matchMedia("(display-mode: standalone)").matches ||
      (navigator as Navigator & { standalone?: boolean }).standalone === true);

  const qiblaDirection = useMemo(() => {
    if (!coordinates) {
      return null;
    }

    return calculateQiblaBearing(coordinates.latitude, coordinates.longitude);
  }, [coordinates]);

  const qiblaNeedleRotation = useMemo(() => {
    if (qiblaDirection === null) {
      return null;
    }

    if (compassHeading === null) {
      return qiblaDirection;
    }

    return normalizeDegrees(qiblaDirection - compassHeading);
  }, [qiblaDirection, compassHeading]);

  const qiblaDelta = useMemo(() => {
    if (qiblaDirection === null || compassHeading === null) {
      return null;
    }

    return shortestAngleDiff(compassHeading, qiblaDirection);
  }, [compassHeading, qiblaDirection]);

  const qiblaAligned = qiblaDelta !== null ? Math.abs(qiblaDelta) <= 8 : false;
  const horizonOffset = clamp(-devicePitch, -30, 30) * 2;
  const horizonRoll = clamp(deviceRoll, -45, 45);

  const unlockFeedbackAudio = useCallback(async () => {
    if (typeof window === "undefined") {
      return;
    }

    const AudioContextConstructor =
      window.AudioContext ?? (window as WindowWithWebkitAudio).webkitAudioContext;

    if (!AudioContextConstructor) {
      return;
    }

    try {
      if (!audioContextRef.current) {
        audioContextRef.current = new AudioContextConstructor();
      }

      if (audioContextRef.current.state === "suspended") {
        await audioContextRef.current.resume();
      }

      if (audioContextRef.current.state === "running") {
        setAudioReady(true);
      }
    } catch {
      setAudioReady(false);
    }
  }, []);

  const playLockFeedback = useCallback(() => {
    const audioContext = audioContextRef.current;
    if (audioContext?.state === "running") {
      const now = audioContext.currentTime;
      const oscillator = audioContext.createOscillator();
      const gainNode = audioContext.createGain();

      oscillator.type = "sine";
      oscillator.frequency.setValueAtTime(1020, now);
      oscillator.frequency.linearRampToValueAtTime(1280, now + 0.08);
      gainNode.gain.setValueAtTime(0.0001, now);
      gainNode.gain.exponentialRampToValueAtTime(0.18, now + 0.02);
      gainNode.gain.exponentialRampToValueAtTime(0.0001, now + 0.18);

      oscillator.connect(gainNode);
      gainNode.connect(audioContext.destination);
      oscillator.start(now);
      oscillator.stop(now + 0.2);
    }

    if ("vibrate" in navigator) {
      navigator.vibrate(18);
    }
  }, []);

  const stopCompass = useCallback((shouldResetState = true) => {
    if (orientationHandlerRef.current) {
      window.removeEventListener("deviceorientation", orientationHandlerRef.current, true);
      orientationHandlerRef.current = null;
    }

    if (shouldResetState) {
      setCompassActive(false);
    }
  }, []);

  const startCompass = useCallback(() => {
    if (!orientationSupported) {
      setCompassError("DeviceOrientation API tidak didukung.");
      return;
    }

    if (orientationHandlerRef.current) {
      return;
    }

    const handleOrientation = (event: DeviceOrientationEvent) => {
      const heading = extractHeading(event);
      if (heading === null) {
        setCompassError("Data kompas belum stabil. Gerakkan perangkat perlahan.");
        return;
      }

      setCompassError(null);
      setCompassHeading(heading);

      if (typeof event.beta === "number") {
        setDevicePitch(event.beta);
      }

      if (typeof event.gamma === "number") {
        setDeviceRoll(event.gamma);
      }
    };

    orientationHandlerRef.current = handleOrientation;
    window.addEventListener("deviceorientation", handleOrientation, true);
    setCompassActive(true);
  }, [orientationSupported]);

  const activateCompass = useCallback(async () => {
    if (!orientationSupported) {
      setCompassError("DeviceOrientation API tidak didukung.");
      return;
    }

    const DeviceOrientation = window.DeviceOrientationEvent as IOSDeviceOrientationEvent;
    if (typeof DeviceOrientation.requestPermission === "function") {
      try {
        const result = await DeviceOrientation.requestPermission();
        if (result !== "granted") {
          setCompassError("Izin kompas ditolak.");
          return;
        }
      } catch {
        setCompassError("Gagal meminta izin kompas.");
        return;
      }
    }

    setCompassError(null);
    startCompass();
  }, [orientationSupported, startCompass]);

  const requestLocation = useCallback(() => {
    if (!geolocationSupported) {
      setQiblaError("Geolocation API tidak didukung browser ini.");
      return;
    }

    setQiblaError(null);
    navigator.geolocation.getCurrentPosition(
      (position) => {
        setCoordinates({
          latitude: position.coords.latitude,
          longitude: position.coords.longitude,
        });
      },
      (error) => {
        setQiblaError(`Lokasi gagal diambil: ${error.message}`);
      },
      {
        enableHighAccuracy: true,
        timeout: 15000,
        maximumAge: 60000,
      },
    );
  }, [geolocationSupported]);

  const stopCamera = useCallback((shouldResetState = true) => {
    if (cameraStreamRef.current) {
      cameraStreamRef.current.getTracks().forEach((track) => track.stop());
      cameraStreamRef.current = null;
    }

    if (videoRef.current) {
      videoRef.current.pause();
      videoRef.current.srcObject = null;
    }

    if (shouldResetState) {
      setCameraActive(false);
    }
  }, []);

  const startCamera = useCallback(
    async (facingMode: CameraFacing) => {
      if (!cameraSupported) {
        setCameraError("Kamera tidak didukung di browser ini.");
        return;
      }

      stopCamera(false);

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: facingMode },
          },
          audio: false,
        });

        cameraStreamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play();
        }

        setCameraFacing(facingMode);
        setCameraError(null);
        setCameraActive(true);
      } catch {
        setCameraError("Izin kamera ditolak atau kamera tidak tersedia.");
        setCameraActive(false);
      }
    },
    [cameraSupported, stopCamera],
  );

  const switchCamera = useCallback(() => {
    const targetFacing: CameraFacing = cameraFacing === "environment" ? "user" : "environment";
    void startCamera(targetFacing);
  }, [cameraFacing, startCamera]);

  const installPwa = useCallback(async () => {
    if (!installPrompt) {
      setInstallMessage("Prompt install belum tersedia. Coba akses via HTTPS di browser mobile.");
      return;
    }

    await installPrompt.prompt();
    const choice = await installPrompt.userChoice;
    if (choice.outcome === "accepted") {
      setInstallMessage("Instalasi aplikasi dimulai.");
    } else {
      setInstallMessage("Instalasi dibatalkan.");
    }
    setInstallPrompt(null);
  }, [installPrompt]);

  useEffect(() => {
    if (!geolocationSupported) {
      return;
    }

    navigator.geolocation.getCurrentPosition(
      (position) => {
        setCoordinates({
          latitude: position.coords.latitude,
          longitude: position.coords.longitude,
        });
      },
      (error) => {
        setQiblaError(`Lokasi gagal diambil: ${error.message}`);
      },
      {
        enableHighAccuracy: true,
        timeout: 15000,
        maximumAge: 60000,
      },
    );
  }, [geolocationSupported]);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }

    const handleBeforeInstallPrompt = (event: Event) => {
      event.preventDefault();
      setInstallPrompt(event as BeforeInstallPromptEvent);
      setInstallMessage(null);
    };

    const handleAppInstalled = () => {
      setInstallPrompt(null);
      setInstallMessage("Aplikasi berhasil dipasang.");
    };

    window.addEventListener("beforeinstallprompt", handleBeforeInstallPrompt as EventListener);
    window.addEventListener("appinstalled", handleAppInstalled);

    return () => {
      window.removeEventListener("beforeinstallprompt", handleBeforeInstallPrompt as EventListener);
      window.removeEventListener("appinstalled", handleAppInstalled);
    };
  }, []);

  useEffect(() => {
    const justLocked = qiblaAligned && !wasAlignedRef.current;
    wasAlignedRef.current = qiblaAligned;

    if (!justLocked) {
      return;
    }

    const now = Date.now();
    if (now - lastLockFeedbackAtRef.current < 1200) {
      return;
    }

    lastLockFeedbackAtRef.current = now;
    playLockFeedback();
  }, [playLockFeedback, qiblaAligned]);

  useEffect(() => {
    return () => {
      stopCompass(false);
      stopCamera(false);

      if (audioContextRef.current) {
        void audioContextRef.current.close();
        audioContextRef.current = null;
      }
    };
  }, [stopCamera, stopCompass]);

  return (
    <div className="min-h-screen bg-[#050814] text-white">
      <PwaRegister />
      <main className="mx-auto w-full max-w-6xl px-4 py-8 sm:px-6">
        <header className="rounded-3xl border border-white/10 bg-gradient-to-r from-slate-900 via-slate-800 to-slate-900 p-6 shadow-2xl shadow-black/30">
          <h1 className="text-xl font-semibold leading-relaxed sm:text-2xl">
            Konsep Aplikasi Website PWA Pencari Arah Kiblat dengan Kamera menggunakan Next.js
          </h1>
          <ul className="mt-5 grid gap-2 sm:grid-cols-2">
            <FeatureRow enabled={coordinates !== null} label="Menggunakan Geolocation API untuk mendapatkan lokasi" />
            <FeatureRow enabled={qiblaDirection !== null} label="Menghitung arah kiblat (Ka'bah)" />
            <FeatureRow enabled={compassHeading !== null} label="Menggunakan DeviceOrientation API (kompas)" />
            <FeatureRow enabled={cameraActive} label="Mengaktifkan kamera (WebRTC) sebagai background AR sederhana" />
            <FeatureRow enabled={isStandalone || installPrompt !== null} label="Bisa di-install sebagai PWA" />
          </ul>
        </header>

        <section className="mt-6 grid gap-5 lg:grid-cols-[1.25fr_0.75fr]">
          <div className="relative min-h-[480px] overflow-hidden rounded-3xl border border-cyan-300/20 bg-slate-900 shadow-2xl shadow-cyan-900/20">
            {cameraActive ? (
              <video
                ref={videoRef}
                autoPlay
                muted
                playsInline
                className="absolute inset-0 h-full w-full object-cover"
              />
            ) : (
              <div className="absolute inset-0 bg-[radial-gradient(circle_at_top,_#172554_0,_#020617_70%)]" />
            )}

            <div className="absolute inset-0 bg-gradient-to-b from-black/20 via-transparent to-black/65" />

            <div className="absolute left-4 top-4 rounded-2xl border border-white/20 bg-black/35 px-4 py-2 text-xs text-slate-100 backdrop-blur">
              Mode AR Kiblat
            </div>

            <div
              className={`absolute right-4 top-4 rounded-2xl border px-4 py-2 text-xs font-semibold backdrop-blur ${
                qiblaAligned
                  ? "border-emerald-300/80 bg-emerald-500/30 text-emerald-100"
                  : "border-amber-200/70 bg-amber-500/20 text-amber-100"
              }`}
            >
              {qiblaDelta === null
                ? "Menunggu heading"
                : qiblaAligned
                  ? "Arah kiblat terkunci"
                  : qiblaDelta > 0
                    ? `Putar kanan ${Math.abs(qiblaDelta).toFixed(0)} deg`
                    : `Putar kiri ${Math.abs(qiblaDelta).toFixed(0)} deg`}
            </div>

            <div className="absolute inset-0 flex items-center justify-center">
              <div
                className="pointer-events-none absolute left-1/2 top-1/2 h-[2px] w-[82%] -translate-x-1/2"
                style={{
                  transform: `translate(-50%, calc(-50% + ${horizonOffset.toFixed(
                    0,
                  )}px)) rotate(${horizonRoll.toFixed(1)}deg)`,
                }}
              >
                <div className="relative h-full w-full bg-cyan-200/90 shadow-[0_0_10px_rgba(103,232,249,0.8)]">
                  <span className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 bg-black/55 px-2 py-0.5 text-[10px] font-semibold tracking-wider text-cyan-100">
                    HORIZON
                  </span>
                </div>
              </div>

              <div className="pointer-events-none absolute left-1/2 top-1/2 h-6 w-6 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-cyan-100/80" />

              <div className="relative h-72 w-72 rounded-full border border-cyan-200/60 bg-black/20 backdrop-blur-sm">
                <div className="absolute inset-3 rounded-full border border-cyan-200/40" />
                <div className="absolute left-1/2 top-3 -translate-x-1/2 text-sm font-semibold">N</div>
                <div className="absolute right-3 top-1/2 -translate-y-1/2 text-sm font-semibold">E</div>
                <div className="absolute bottom-3 left-1/2 -translate-x-1/2 text-sm font-semibold">S</div>
                <div className="absolute left-3 top-1/2 -translate-y-1/2 text-sm font-semibold">W</div>

                {qiblaNeedleRotation !== null && (
                  <div
                    className="pointer-events-none absolute left-1/2 top-1/2 h-0 w-0"
                    style={{ transform: `translate(-50%, -50%) rotate(${qiblaNeedleRotation.toFixed(2)}deg)` }}
                  >
                    <div className="h-24 w-1 -translate-y-24 rounded-full bg-emerald-300 shadow-[0_0_16px_rgba(110,231,183,0.8)]" />
                    <div className="absolute left-1/2 top-0 h-0 w-0 -translate-x-1/2 -translate-y-1 border-x-[8px] border-b-[16px] border-x-transparent border-b-emerald-300" />
                  </div>
                )}

                <div className="absolute left-1/2 top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white" />
              </div>
            </div>

            <div className="absolute inset-x-4 bottom-4 flex flex-wrap gap-2">
              <button
                onClick={() => {
                  void unlockFeedbackAudio();
                  if (cameraActive) {
                    stopCamera();
                    return;
                  }
                  void startCamera(cameraFacing);
                }}
                className="rounded-full border border-white/30 bg-black/45 px-4 py-2 text-xs font-medium backdrop-blur transition hover:bg-black/65"
              >
                {cameraActive ? "Matikan Kamera" : "Aktifkan Kamera"}
              </button>
              <button
                onClick={() => {
                  void unlockFeedbackAudio();
                  switchCamera();
                }}
                disabled={!cameraActive}
                className="rounded-full border border-white/30 bg-black/45 px-4 py-2 text-xs font-medium backdrop-blur transition enabled:hover:bg-black/65 disabled:opacity-40"
              >
                Ganti Kamera
              </button>
              <button
                onClick={() => {
                  void unlockFeedbackAudio();
                  void activateCompass();
                }}
                className="rounded-full border border-white/30 bg-black/45 px-4 py-2 text-xs font-medium backdrop-blur transition hover:bg-black/65"
              >
                {compassActive ? "Kompas Aktif" : "Aktifkan Kompas"}
              </button>
              <button
                onClick={() => {
                  void unlockFeedbackAudio();
                  requestLocation();
                }}
                className="rounded-full border border-white/30 bg-black/45 px-4 py-2 text-xs font-medium backdrop-blur transition hover:bg-black/65"
              >
                Perbarui Lokasi
              </button>
              <button
                onClick={() => {
                  void unlockFeedbackAudio();
                }}
                className="rounded-full border border-white/30 bg-black/45 px-4 py-2 text-xs font-medium backdrop-blur transition hover:bg-black/65"
              >
                {audioReady ? "Suara Siap" : "Aktifkan Suara"}
              </button>
            </div>
          </div>

          <aside className="rounded-3xl border border-white/10 bg-slate-900/80 p-5 shadow-xl shadow-black/20">
            <h2 className="text-lg font-semibold">Data Sensor</h2>
            <div className="mt-4 grid gap-3 text-sm">
              <div className="rounded-xl border border-white/10 bg-slate-800/70 p-3">
                <p className="text-slate-300">Lokasi</p>
                <p className="mt-1 font-medium">
                  {coordinates
                    ? `${coordinates.latitude.toFixed(5)}, ${coordinates.longitude.toFixed(5)}`
                    : "Belum tersedia"}
                </p>
              </div>
              <div className="rounded-xl border border-white/10 bg-slate-800/70 p-3">
                <p className="text-slate-300">Arah Kiblat</p>
                <p className="mt-1 font-medium">
                  {qiblaDirection !== null ? `${qiblaDirection.toFixed(1)} derajat` : "Belum tersedia"}
                </p>
              </div>
              <div className="rounded-xl border border-white/10 bg-slate-800/70 p-3">
                <p className="text-slate-300">Heading Perangkat</p>
                <p className="mt-1 font-medium">
                  {compassHeading !== null ? `${compassHeading.toFixed(1)} derajat` : "Belum tersedia"}
                </p>
              </div>
              <div className="rounded-xl border border-white/10 bg-slate-800/70 p-3">
                <p className="text-slate-300">Deviasi Kiblat</p>
                <p className={`mt-1 font-medium ${qiblaAligned ? "text-emerald-300" : "text-amber-200"}`}>
                  {qiblaDelta !== null ? `${Math.abs(qiblaDelta).toFixed(1)} deg` : "Belum tersedia"}
                </p>
              </div>
              <div className="rounded-xl border border-white/10 bg-slate-800/70 p-3">
                <p className="text-slate-300">Feedback Audio</p>
                <p className="mt-1 font-medium">{audioReady ? "Aktif" : "Belum aktif"}</p>
              </div>
            </div>

            <div className="mt-4 space-y-2 text-xs">
              {qiblaError && <p className="rounded-lg bg-amber-200/90 px-3 py-2 text-amber-900">{qiblaError}</p>}
              {compassError && (
                <p className="rounded-lg bg-amber-200/90 px-3 py-2 text-amber-900">{compassError}</p>
              )}
              {cameraError && <p className="rounded-lg bg-amber-200/90 px-3 py-2 text-amber-900">{cameraError}</p>}
              {installMessage && (
                <p className="rounded-lg bg-emerald-200/90 px-3 py-2 text-emerald-900">{installMessage}</p>
              )}
            </div>

            {!isStandalone && (
              <button
                onClick={() => {
                  void unlockFeedbackAudio();
                  void installPwa();
                }}
                className="mt-5 w-full rounded-xl bg-emerald-500 px-4 py-2 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400"
              >
                Install PWA
              </button>
            )}

            <p className="mt-4 text-xs text-slate-400">
              Tips: gunakan HTTPS, arahkan perangkat ke utara, lalu kalibrasi kompas agar hasil lebih akurat.
            </p>
          </aside>
        </section>
      </main>
    </div>
  );
}
