import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import './style/guiar.css';
import {
  SUPPORTED_LANGUAGES,
  getDictionary,
  loadLanguage,
  saveLanguage,
} from './services/i18n';
import {
  clearSessionData,
  enqueueTelemetryBatch,
  getActiveSession,
  getPendingSyncCount,
  getQualityTier,
  getSessionBreadcrumbs,
  markPendingQueueSynced,
  recordBreadcrumb,
  saveSessionBase,
} from './services/db';

const SESSION_ID = 'default-trail';
const BATCH_SIZE = 5;

const SAMPLE_TRAILS = [
  {
    id: 'san-bernardo-salta',
    province: 'Salta',
    name: 'Cerro San Bernardo · Sendero Principal',
    distanceKm: '2.4 km',
    elevationGain: '+280 m',
    difficulty: 'Moderada',
    status: 'Habilitado',
  },
  {
    id: 'serranias-hornocal-jujuy',
    province: 'Jujuy',
    name: 'Mirador del Hornocal · Tramo Alto',
    distanceKm: '4.1 km',
    elevationGain: '+420 m',
    difficulty: 'Exigente',
    status: 'Consultar parte',
  },
  {
    id: 'cerro-munoz-tucuman',
    province: 'Tucumán',
    name: 'Quebrada & Sendero de Altura · NOA',
    distanceKm: '5.6 km',
    elevationGain: '+510 m',
    difficulty: 'Exigente',
    status: 'Habilitado',
  },
];

function toRad(deg) {
  return (deg * Math.PI) / 180;
}

function toDeg(rad) {
  return (rad * 180) / Math.PI;
}

function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) *
      Math.cos(toRad(lat2)) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

function calculateBearing(lat1, lon1, lat2, lon2) {
  const dLon = toRad(lon2 - lon1);
  const y = Math.sin(dLon) * Math.cos(toRad(lat2));
  const x =
    Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) -
    Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(dLon);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

function formatDistance(meters) {
  if (meters == null || Number.isNaN(meters)) return '--';
  if (meters < 1000) return `${Math.round(meters)} m`;
  return `${(meters / 1000).toFixed(2)} km`;
}

function formatSignalLabel(accuracyMeters) {
  const tier = getQualityTier(accuracyMeters);
  if (tier === 'unknown') return 'Sin dato GPS';
  const rounded = Math.round(accuracyMeters);
  if (tier === 'optimal') return `Óptima (±${rounded} m)`;
  if (tier === 'acceptable') return `Aceptable (±${rounded} m)`;
  return `Baja / Quebrada (±${rounded} m)`;
}

export default function App() {
  const [lang, setLang] = useState(() => loadLanguage());
  const t = useMemo(() => getDictionary(lang), [lang]);

  const [activeTab, setActiveTab] = useState('inicio');
  const [isOnline, setIsOnline] = useState(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );

  const [currentPos, setCurrentPos] = useState(null);
  const [gpsError, setGpsError] = useState('');
  const [heading, setHeading] = useState(0);
  const [basePoint, setBasePoint] = useState(null);
  const [breadcrumbs, setBreadcrumbs] = useState([]);
  const [pendingSyncCount, setPendingSyncCount] = useState(0);
  const [syncMessage, setSyncMessage] = useState('');
  const [cameraActive, setCameraActive] = useState(false);
  const [sosModalOpen, setSosModalOpen] = useState(false);
  const [provinceFilter, setProvinceFilter] = useState('Todas');

  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const lastBreadcrumbRef = useRef(null);
  const isRecordingRef = useRef(false);

  const refreshOfflineState = useCallback(async () => {
    const [session, points, pendingCount] = await Promise.all([
      getActiveSession(SESSION_ID),
      getSessionBreadcrumbs(SESSION_ID),
      getPendingSyncCount(),
    ]);
    setBasePoint(session?.basePoint ?? null);
    setBreadcrumbs(points);
    setPendingSyncCount(pendingCount);
    lastBreadcrumbRef.current = points.length ? points[points.length - 1] : null;
  }, []);

  useEffect(() => {
    refreshOfflineState();
  }, [refreshOfflineState]);

  useEffect(() => {
    saveLanguage(lang);
  }, [lang]);

  useEffect(() => {
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  // Geolocalización y persistencia en IndexedDB cada ~15 m sin descartar lecturas degradadas
  useEffect(() => {
    if (!('geolocation' in navigator)) {
      setGpsError('Geolocalización no disponible en este dispositivo.');
      return;
    }

    const watchId = navigator.geolocation.watchPosition(
      async (pos) => {
        setGpsError('');
        const nextPoint = {
          lat: pos.coords.latitude,
          lon: pos.coords.longitude,
          alt: pos.coords.altitude,
          accuracy: pos.coords.accuracy,
          altitudeAccuracy: pos.coords.altitudeAccuracy,
          heading: pos.coords.heading,
          speed: pos.coords.speed,
          timestamp: pos.timestamp || Date.now(),
        };
        setCurrentPos(nextPoint);

        const last = lastBreadcrumbRef.current;
        if (!last || isRecordingRef.current) return;

        const moved = haversineMeters(last.lat, last.lon, nextPoint.lat, nextPoint.lon);
        if (moved >= 15) {
          isRecordingRef.current = true;
          try {
            const saved = await recordBreadcrumb(SESSION_ID, nextPoint, {
              isOnline: navigator.onLine,
            });
            lastBreadcrumbRef.current = saved;
            const updatedList = await getSessionBreadcrumbs(SESSION_ID);
            setBreadcrumbs(updatedList);

            if (updatedList.length % BATCH_SIZE === 0) {
              const recentSlice = updatedList.slice(-BATCH_SIZE);
              await enqueueTelemetryBatch({
                sessionId: SESSION_ID,
                points: recentSlice,
              });
              setPendingSyncCount(await getPendingSyncCount());
            }
          } finally {
            isRecordingRef.current = false;
          }
        }
      },
      (err) => {
        setGpsError(err.message || 'No se pudo obtener posición GPS.');
      },
      {
        enableHighAccuracy: true,
        timeout: 15000,
        maximumAge: 0,
      }
    );

    return () => navigator.geolocation.clearWatch(watchId);
  }, []);

  // Brújula / orientación del dispositivo
  useEffect(() => {
    const handleOrientation = (event) => {
      if (typeof event.webkitCompassHeading === 'number') {
        setHeading(event.webkitCompassHeading);
        return;
      }
      if (typeof event.alpha === 'number') {
        setHeading((360 - event.alpha) % 360);
      }
    };

    window.addEventListener('deviceorientationabsolute', handleOrientation, true);
    window.addEventListener('deviceorientation', handleOrientation, true);
    return () => {
      window.removeEventListener('deviceorientationabsolute', handleOrientation, true);
      window.removeEventListener('deviceorientation', handleOrientation, true);
    };
  }, []);

  // Control de cámara RA / Modo Ahorro
  useEffect(() => {
    let cancelled = false;

    async function toggleCamera() {
      if (cameraActive) {
        try {
          if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            setCameraActive(false);
            return;
          }
          const stream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: { ideal: 'environment' } },
            audio: false,
          });
          if (cancelled) {
            stream.getTracks().forEach((tr) => tr.stop());
            return;
          }
          streamRef.current = stream;
          if (videoRef.current) {
            videoRef.current.srcObject = stream;
          }
        } catch {
          if (!cancelled) setCameraActive(false);
        }
      } else if (streamRef.current) {
        streamRef.current.getTracks().forEach((tr) => tr.stop());
        streamRef.current = null;
      }
    }

    toggleCamera();

    return () => {
      cancelled = true;
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((tr) => tr.stop());
        streamRef.current = null;
      }
    };
  }, [cameraActive]);

  const distanceToBase = useMemo(() => {
    if (!currentPos || !basePoint) return null;
    return haversineMeters(currentPos.lat, currentPos.lon, basePoint.lat, basePoint.lon);
  }, [currentPos, basePoint]);

  const bearingToBase = useMemo(() => {
    if (!currentPos || !basePoint) return null;
    return calculateBearing(currentPos.lat, currentPos.lon, basePoint.lat, basePoint.lon);
  }, [currentPos, basePoint]);

  const arrowRotation = useMemo(() => {
    if (bearingToBase == null) return 0;
    return ((bearingToBase - heading) % 360 + 360) % 360;
  }, [bearingToBase, heading]);

  const elevationDelta = useMemo(() => {
    if (
      currentPos?.alt == null ||
      basePoint?.alt == null ||
      Number.isNaN(currentPos.alt) ||
      Number.isNaN(basePoint.alt)
    ) {
      return '--';
    }
    const diff = Math.round(currentPos.alt - basePoint.alt);
    return `${diff >= 0 ? '+' : ''}${diff} m`;
  }, [currentPos, basePoint]);

  async function handleSetBase() {
    if (!currentPos) return;
    const origin = { ...currentPos, timestamp: Date.now() };
    await clearSessionData(SESSION_ID);
    await saveSessionBase(SESSION_ID, origin);
    const firstPoint = await recordBreadcrumb(SESSION_ID, origin, { isOnline });
    await enqueueTelemetryBatch({ sessionId: SESSION_ID, points: [firstPoint] }, 'session_start');
    await refreshOfflineState();
    window.alert(t.baseFixedAlert);
  }

  async function handleResetTrail() {
    if (!window.confirm(t.resetConfirm)) return;
    await clearSessionData(SESSION_ID);
    setBasePoint(null);
    setBreadcrumbs([]);
    lastBreadcrumbRef.current = null;
    setCameraActive(false);
  }

  async function handleOpenSos() {
    setSosModalOpen(true);
    await enqueueTelemetryBatch(
      {
        sessionId: SESSION_ID,
        position: currentPos,
        basePoint,
        breadcrumbsCount: breadcrumbs.length,
        triggeredAt: Date.now(),
      },
      'sos_alert'
    );
    setPendingSyncCount(await getPendingSyncCount());
  }

  async function handleManualSync() {
    if (!isOnline) {
      setSyncMessage('Sin conexión: los lotes siguen resguardados en IndexedDB.');
      return;
    }
    const syncedCount = await markPendingQueueSynced();
    await refreshOfflineState();
    setSyncMessage(
      syncedCount > 0
        ? `Sincronización local completada (${syncedCount} lote(s) marcados).`
        : 'No hay lotes pendientes por sincronizar.'
    );
  }

  const filteredTrails = useMemo(() => {
    if (provinceFilter === 'Todas') return SAMPLE_TRAILS;
    return SAMPLE_TRAILS.filter((item) => item.province === provinceFilter);
  }, [provinceFilter]);

  const navItems = [
    { id: 'inicio', label: t.navInicio },
    { id: 'senderos', label: t.navSenderos },
    { id: 'retorno', label: t.navRetorno },
    { id: 'mochila', label: t.navMochila },
  ];

  return (
    <div className="guiar-shell">
      <header className="guiar-topbar">
        <div className="guiar-brand">
          <div>
            <div className="guiar-brand-title">GuiAR</div>
            <div className="guiar-brand-sub">{t.regionTag}</div>
          </div>
        </div>

        <div className="guiar-topbar-actions">
          <div className="guiar-lang-group" role="group" aria-label="Idioma">
            {SUPPORTED_LANGUAGES.map((item) => (
              <button
                key={item.code}
                type="button"
                onClick={() => setLang(item.code)}
                className={`guiar-lang-btn ${lang === item.code ? 'is-active' : ''}`}
                title={item.name}
              >
                {item.label}
              </button>
            ))}
          </div>

          <button type="button" className="guiar-sos-pill" onClick={handleOpenSos}>
            {t.sosButton}
          </button>
        </div>
      </header>

      <div className="guiar-body">
        <aside className="guiar-sidebar" aria-label="Navegación principal">
          {navItems.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setActiveTab(item.id)}
              className={`guiar-sidebar-btn ${activeTab === item.id ? 'is-active' : ''}`}
            >
              {item.label}
            </button>
          ))}
        </aside>

        <main className="guiar-main">
          {activeTab === 'inicio' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              <section className="guiar-card">
                <p style={{ margin: '0 0 6px', fontSize: 12, fontWeight: 700, opacity: 0.8 }}>
                  {isOnline ? 'Conexión detectada' : 'Sin señal · Modo local activo'} ·{' '}
                  {formatSignalLabel(currentPos?.accuracy)}
                </p>
                <h1 style={{ margin: '0 0 8px', fontSize: 26 }}>{t.heroTitle}</h1>
                <p style={{ margin: '0 0 16px', lineHeight: 1.5 }}>{t.heroSubtitle}</p>
                <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="guiar-btn-primary"
                    onClick={() => setActiveTab('retorno')}
                  >
                    {t.openRetorno}
                  </button>
                  <button
                    type="button"
                    className="guiar-btn-secondary"
                    onClick={() => setActiveTab('senderos')}
                  >
                    {t.openSenderos}
                  </button>
                </div>
              </section>

              <section className="guiar-grid-2">
                <div className="guiar-card">
                  <h2 style={{ margin: '0 0 6px', fontSize: 16 }}>Estado de travesía</h2>
                  <p style={{ margin: 0, fontSize: 14 }}>
                    Base: <strong>{basePoint ? 'Fijada' : 'Sin fijar'}</strong> ·{' '}
                    {t.waypointsLabel}:{' '}
                    <strong className="guiar-tabular">{breadcrumbs.length}</strong> · Lotes
                    pendientes: <strong className="guiar-tabular">{pendingSyncCount}</strong>
                  </p>
                </div>
                <div className="guiar-card">
                  <h2 style={{ margin: '0 0 6px', fontSize: 16 }}>Aviso de referencia</h2>
                  <p style={{ margin: 0, fontSize: 13 }}>{t.demoNotice}</p>
                </div>
              </section>
            </div>
          )}

          {activeTab === 'senderos' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              <section className="guiar-card">
                <h1 style={{ margin: '0 0 10px', fontSize: 22 }}>{t.navSenderos} · NOA</h1>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  {['Todas', 'Salta', 'Jujuy', 'Tucumán'].map((prov) => (
                    <button
                      key={prov}
                      type="button"
                      onClick={() => setProvinceFilter(prov)}
                      className={
                        provinceFilter === prov ? 'guiar-btn-primary' : 'guiar-btn-secondary'
                      }
                      style={{ minHeight: 40, padding: '8px 14px' }}
                    >
                      {prov}
                    </button>
                  ))}
                </div>
              </section>

              <section className="guiar-grid-2">
                {filteredTrails.map((trail) => (
                  <article key={trail.id} className="guiar-card">
                    <div style={{ fontSize: 12, fontWeight: 700, opacity: 0.75 }}>
                      {trail.province} · {trail.status}
                    </div>
                    <h2 style={{ margin: '6px 0 8px', fontSize: 17 }}>{trail.name}</h2>
                    <p className="guiar-tabular" style={{ margin: '0 0 12px', fontSize: 13 }}>
                      Distancia: <strong>{trail.distanceKm}</strong> · Desnivel:{' '}
                      <strong>{trail.elevationGain}</strong> · Dificultad:{' '}
                      <strong>{trail.difficulty}</strong>
                    </p>
                    <button
                      type="button"
                      className="guiar-btn-secondary"
                      onClick={() => setActiveTab('retorno')}
                    >
                      {t.openRetorno}
                    </button>
                  </article>
                ))}
              </section>
            </div>
          )}

          {activeTab === 'retorno' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              <section className="guiar-card-dark">
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    gap: 8,
                    flexWrap: 'wrap',
                    marginBottom: 12,
                  }}
                >
                  <span style={{ fontSize: 12, fontWeight: 700 }}>
                    GPS: {formatSignalLabel(currentPos?.accuracy)}
                  </span>
                  <span style={{ fontSize: 12, fontWeight: 700 }}>
                    {isOnline ? 'Online' : 'Offline · IndexedDB'}
                  </span>
                </div>

                {gpsError && (
                  <p style={{ margin: '0 0 12px', color: '#FCA5A5', fontSize: 13 }}>{gpsError}</p>
                )}

                <div
                  style={{
                    position: 'relative',
                    minHeight: 240,
                    borderRadius: 14,
                    overflow: 'hidden',
                    backgroundColor: '#142227',
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    justifyContent: 'center',
                    padding: 16,
                    marginBottom: 14,
                  }}
                >
                  {cameraActive && (
                    <video
                      ref={videoRef}
                      autoPlay
                      playsInline
                      muted
                      style={{
                        position: 'absolute',
                        inset: 0,
                        width: '100%',
                        height: '100%',
                        objectFit: 'cover',
                        opacity: 0.72,
                      }}
                    />
                  )}

                  <div style={{ position: 'relative', zIndex: 2, textAlign: 'center' }}>
                    <div
                      style={{
                        fontSize: 56,
                        lineHeight: 1,
                        transform: `rotate(${arrowRotation}deg)`,
                        transition: 'transform 120ms linear',
                        color: '#8CE026',
                        marginBottom: 8,
                      }}
                      aria-hidden="true"
                    >
                      ↑
                    </div>
                    <div className="guiar-tabular" style={{ fontSize: 30, fontWeight: 800 }}>
                      {basePoint ? formatDistance(distanceToBase) : 'Sin base'}
                    </div>
                    <div style={{ fontSize: 13, opacity: 0.9, marginTop: 4 }}>
                      {t.distanceLabel}
                    </div>
                  </div>
                </div>

                <div
                  className="guiar-tabular"
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
                    gap: 10,
                    marginBottom: 14,
                    fontSize: 13,
                  }}
                >
                  <div className="guiar-card" style={{ padding: 10 }}>
                    <div style={{ fontSize: 11, opacity: 0.75 }}>{t.headingLabel}</div>
                    <strong>{Math.round(heading)}°</strong>
                  </div>
                  <div className="guiar-card" style={{ padding: 10 }}>
                    <div style={{ fontSize: 11, opacity: 0.75 }}>{t.waypointsLabel}</div>
                    <strong>{breadcrumbs.length}</strong>
                  </div>
                  <div className="guiar-card" style={{ padding: 10 }}>
                    <div style={{ fontSize: 11, opacity: 0.75 }}>{t.elevationDelta}</div>
                    <strong>{elevationDelta}</strong>
                  </div>
                </div>

                <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="guiar-btn-primary"
                    onClick={handleSetBase}
                    disabled={!currentPos}
                  >
                    {t.setBase}
                  </button>
                  <button
                    type="button"
                    className="guiar-btn-secondary"
                    onClick={() => setCameraActive((prev) => !prev)}
                  >
                    {cameraActive ? t.cameraOn : t.cameraOff}
                  </button>
                  <button type="button" className="guiar-btn-secondary" onClick={handleResetTrail}>
                    {t.resetTrip}
                  </button>
                </div>
              </section>
            </div>
          )}

          {activeTab === 'mochila' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              <section className="guiar-card">
                <h1 style={{ margin: '0 0 8px', fontSize: 22 }}>{t.navMochila}</h1>
                <p style={{ margin: '0 0 10px', fontSize: 14 }}>
                  Estado de red: <strong>{isOnline ? 'En línea' : 'Sin señal (offline)'}</strong>
                </p>
                <p className="guiar-tabular" style={{ margin: '0 0 10px', fontSize: 14 }}>
                  Base guardada en IndexedDB: <strong>{basePoint ? 'Sí' : 'No'}</strong> ·{' '}
                  {t.waypointsLabel}: <strong>{breadcrumbs.length}</strong> · Lotes en cola:{' '}
                  <strong>{pendingSyncCount}</strong>
                </p>
                <p style={{ margin: '0 0 14px', fontSize: 13, opacity: 0.85 }}>
                  Todos los puntos se conservan localmente en IndexedDB con su nivel de precisión
                  estimada, incluso en quebradas o bajo cobertura vegetal densa.
                </p>
                <button type="button" className="guiar-btn-primary" onClick={handleManualSync}>
                  Sincronizar lotes pendientes
                </button>
                {syncMessage && (
                  <p style={{ margin: '10px 0 0', fontSize: 13, fontWeight: 600 }}>{syncMessage}</p>
                )}
              </section>
            </div>
          )}
        </main>
      </div>

      <nav className="guiar-bottom-nav" aria-label="Navegación móvil">
        {navItems.map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => setActiveTab(item.id)}
            className={`guiar-nav-btn ${activeTab === item.id ? 'is-active' : ''}`}
          >
            <span>{item.label}</span>
          </button>
        ))}
      </nav>

      {sosModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Asistencia SOS"
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 50,
            backgroundColor: 'rgba(15, 23, 26, 0.78)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 16,
          }}
        >
          <div className="guiar-card" style={{ maxWidth: 420, width: '100%' }}>
            <h2 style={{ margin: '0 0 8px', color: 'var(--guiar-danger)' }}>
              {t.sosButton} · Referencia local
            </h2>
            <p className="guiar-tabular" style={{ margin: '0 0 12px', fontSize: 13 }}>
              {currentPos
                ? `Lat: ${currentPos.lat.toFixed(5)} · Lon: ${currentPos.lon.toFixed(5)} · ${formatSignalLabel(currentPos.accuracy)}`
                : 'Esperando lectura GPS actual...'}
            </p>
            <p style={{ margin: '0 0 16px', fontSize: 13, lineHeight: 1.45 }}>
              Evento SOS registrado en la cola local de IndexedDB ({pendingSyncCount} lote(s)
              pendiente(s)). Si no hay señal, mantené la calma, conservá batería y comunicá tus
              coordenadas apenas recuperes cobertura.
            </p>
            <button
              type="button"
              className="guiar-btn-primary"
              onClick={() => setSosModalOpen(false)}
            >
              Cerrar
            </button>
          </div>
        </div>
      )}
    </div>
  );
}