import React, { useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator, Alert, Platform, Pressable, ScrollView, StyleSheet,
  Switch, Text, TextInput, View,
} from 'react-native';
import { Feather } from '@expo/vector-icons';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as DocumentPicker from 'expo-document-picker';
import { File as ExpoFile, Paths } from 'expo-file-system';
import * as SecureStore from 'expo-secure-store';
import * as Sharing from 'expo-sharing';
import { fetch as expoFetch } from 'expo/fetch';
import {
  getCreateSliceJobUrl, getGetSliceJobDownloadUrl, setAuthTokenGetter, setBaseUrl,
  useCreateSliceJob, useGetSliceJob, useHealthCheck,
} from '@workspace/api-client-react';
import type { CreateSliceJob, SliceJob } from '@workspace/api-client-react';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useColors } from '@/hooks/useColors';
import colors from '@/constants/colors';

type ModelMeta = { name: string; uri: string; size?: number; mimeType?: string };
type Material = 'PLA' | 'PETG';
type Layer = '0.16' | '0.20' | '0.28';
type Infill = 15 | 40 | 80;
type StoredState = { material: Material; layer: Layer; infill: Infill; supports: boolean; model: ModelMeta | null };
const STORAGE_KEY = 'cloud-slicer-settings-v1';
const DEFAULT_STATE: StoredState = { material: 'PLA', layer: '0.20', infill: 15, supports: false, model: null };
function Choice<T extends string | number>({ value, options, onChange }: {
  value: T; options: T[]; onChange: (value: T) => void; styles: ReturnType<typeof createStyles>;
}) {
  return <View style={styles.choiceRow}>{options.map((option) => (
    <Pressable key={String(option)} onPress={() => onChange(option)} style={[styles.choice, value === option && styles.choiceActive]}>
      <Text style={[styles.choiceText, value === option && styles.choiceTextActive]}>{String(option)}</Text>
    </Pressable>
  ))}</View>;
}

export default function WorkshopScreen() {
  const insets = useSafeAreaInsets();
  const colors = useColors();
  const styles = createStyles(colors);
  const [settings, setSettings] = useState<StoredState>(DEFAULT_STATE);
  const [settingsHydrated, setSettingsHydrated] = useState(false);
  const [baseUrl, setBaseUrlState] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [serverOpen, setServerOpen] = useState(false);
  const [jobId, setJobId] = useState('');
  const [submitError, setSubmitError] = useState('');
  const [downloadBusy, setDownloadBusy] = useState(false);
  const [nativeUploading, setNativeUploading] = useState(false);
  const createJob = useCreateSliceJob();
  const health = useHealthCheck({ query: { enabled: !!baseUrl, retry: false, refetchOnWindowFocus: false } });
  const jobQuery = useGetSliceJob(jobId, {
    query: {
      enabled: !!jobId,
      refetchInterval: (query) => {
        const status = query.state.data?.status;
        return status === 'completed' || status === 'failed' ? false : 1800;
      },
      retry: 2,
    },
  });
  const job = jobQuery.data as SliceJob | undefined;
  const busy = nativeUploading || createJob.isPending || (!!job && (job.status === 'queued' || job.status === 'slicing'));
  const normalizedUrl = useMemo(() => baseUrl.trim().replace(/\/+$/, ''), [baseUrl]);
  const canStart = !!settings.model && !!normalizedUrl && !busy;

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const [stored, savedUrl, savedKey] = await Promise.all([
          AsyncStorage.getItem(STORAGE_KEY),
          AsyncStorage.getItem('cloud-slicer-base-url'),
          Platform.OS === 'web' ? Promise.resolve('') : SecureStore.getItemAsync('cloud-slicer-api-key'),
        ]);
        if (!alive) return;
        if (stored) {
          const parsed = JSON.parse(stored) as StoredState;
          const restored = { ...DEFAULT_STATE, ...parsed };
          if (restored.model && Platform.OS !== 'web' && !new ExpoFile(restored.model.uri).exists) {
            restored.model = null;
            setSubmitError('Poprzedni plik wygasł lub został usunięty. Wybierz model ponownie.');
          }
          setSettings(restored);
        }
        if (savedUrl) {
          setBaseUrlState(savedUrl);
          setBaseUrl(savedUrl);
        }
        if (savedKey) setApiKey(savedKey);
      } catch {
        setSubmitError('Ustawienia nie mogły zostać odczytane. Możesz skonfigurować je ponownie.');
      } finally {
        if (alive) setSettingsHydrated(true);
      }
    })();
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    if (!settingsHydrated) return;
    AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(settings)).catch(() => undefined);
  }, [settings, settingsHydrated]);

  const updateServerUrl = (value: string) => {
    setBaseUrlState(value);
    const clean = value.trim().replace(/\/+$/, '');
    setBaseUrl(clean || null);
    AsyncStorage.setItem('cloud-slicer-base-url', clean).catch(() => undefined);
  };

  const saveApiKey = async (value: string) => {
    setApiKey(value);
    if (Platform.OS !== 'web') {
      if (value) await SecureStore.setItemAsync('cloud-slicer-api-key', value);
      else await SecureStore.deleteItemAsync('cloud-slicer-api-key');
    }
    // Web keys intentionally remain in component memory only for this browser session.
    if (Platform.OS === 'web') {
      setAuthTokenGetter(value ? () => value : null);
    }
  };

  const notify = (message: string) => {
    if (Platform.OS === 'web') {
      setSubmitError(message);
      return;
    }
    Alert.alert('Cloud Slicer', message);
  };

  const chooseModel = async () => {
    setSubmitError('');
    try {
      const result = await DocumentPicker.getDocumentAsync({
        type: ['model/stl', 'application/vnd.ms-pki.stl', 'application/octet-stream', 'application/vnd.ms-3mfdocument'],
        copyToCacheDirectory: true,
        multiple: false,
      });
      if (result.canceled || !result.assets?.[0]) return;
      const asset = result.assets[0];
      const ext = asset.name.split('.').pop()?.toLowerCase();
      if (ext !== 'stl' && ext !== '3mf') {
        notify('Wybierz plik .stl albo .3mf.');
        return;
      }
      const model: ModelMeta = { name: asset.name, uri: asset.uri, size: asset.size, mimeType: asset.mimeType };
      if (Platform.OS !== 'web') {
        const localFile = new ExpoFile(asset.uri);
        if (!localFile.exists) {
          notify('Nie udało się skopiować modelu do pamięci aplikacji. Wybierz plik ponownie.');
          return;
        }
      }
      setSettings((current) => ({ ...current, model }));
    } catch {
      notify('Nie udało się otworzyć pliku. Spróbuj ponownie.');
    }
  };

  const prepareFile = async (): Promise<Blob> => {
    const model = settings.model;
    if (!model) throw new Error('Najpierw wybierz model 3D.');
    if (Platform.OS !== 'web') {
      const file = new ExpoFile(model.uri);
      if (!file.exists) throw new Error('Plik zniknął z pamięci urządzenia. Wybierz model ponownie.');
      return file as unknown as Blob;
    }
    const response = await fetch(model.uri);
    if (!response.ok) throw new Error('Nie można odczytać wybranego pliku. Wybierz go ponownie.');
    return response.blob();
  };

  const submit = async () => {
    setSubmitError('');
    if (!normalizedUrl) {
      setServerOpen(true);
      setSubmitError('Dodaj adres backendu, aby rozpocząć.');
      return;
    }
    if (Platform.OS !== 'web') setNativeUploading(true);
    try {
      const file = await prepareFile();
      const body: CreateSliceJob = {
        file, material: settings.material, layer_height: settings.layer,
        infill: settings.infill, supports: settings.supports,
      };
      let result: SliceJob;
      if (Platform.OS === 'web') {
        result = await createJob.mutateAsync({ data: body });
      } else {
        const form = new FormData();
        form.append('file', file as unknown as Blob, settings.model?.name);
        form.append('material', settings.material);
        form.append('layer_height', settings.layer);
        form.append('infill', String(settings.infill));
        form.append('supports', String(settings.supports));
        const token = await SecureStore.getItemAsync('cloud-slicer-api-key');
        const response = await expoFetch(`${normalizedUrl}${getCreateSliceJobUrl()}`, {
          method: 'POST',
          body: form,
          headers: token ? { Authorization: `Bearer ${token}` } : undefined,
        });
        if (!response.ok) throw new Error(`Serwer odrzucił zadanie (HTTP ${response.status}).`);
        result = await response.json() as SliceJob;
      }
      setJobId(result.job_id);
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : 'Nie udało się wysłać modelu. Sprawdź połączenie i spróbuj ponownie.');
    } finally {
      if (Platform.OS !== 'web') setNativeUploading(false);
    }
  };

  const deliverGcode = async () => {
    if (!jobId) return;
    setDownloadBusy(true);
    setSubmitError('');
    try {
      const fileUrl = `${normalizedUrl}${getGetSliceJobDownloadUrl(jobId)}`;
      if (Platform.OS === 'web') {
        const headers: Record<string, string> = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
        const response = await fetch(fileUrl, { headers });
        if (!response.ok) throw new Error(`Pobranie nie powiodło się (HTTP ${response.status}).`);
        const blob = await response.blob();
        const objectUrl = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = objectUrl;
        anchor.download = job?.file_name || settings.model?.name.replace(/\.(stl|3mf)$/i, '.gcode') || 'model.gcode';
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        URL.revokeObjectURL(objectUrl);
      } else {
        const token = await SecureStore.getItemAsync('cloud-slicer-api-key');
        const response = await expoFetch(fileUrl, { headers: token ? { Authorization: `Bearer ${token}` } : undefined });
        if (!response.ok) throw new Error(`Pobranie nie powiodło się (HTTP ${response.status}).`);
        const text = await response.text();
        const destination = new ExpoFile(Paths.cache, `cloud-slicer-${jobId}.gcode`);
        destination.write(text);
        const available = await Sharing.isAvailableAsync();
        if (!available) throw new Error('Udostępnianie plików nie jest dostępne na tym urządzeniu.');
        await Sharing.shareAsync(destination.uri, { mimeType: 'text/plain', dialogTitle: 'Zapisz lub udostępnij G-code' });
      }
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : 'Nie można pobrać pliku G-code.');
    } finally {
      setDownloadBusy(false);
    }
  };

  const clearJob = () => {
    setJobId('');
    setSubmitError('');
  };

  const displayProgress = Math.max(0, Math.min(100, job?.progress ?? 0));
  const stateTitle = nativeUploading ? 'Wysyłanie modelu'
    : job?.status === 'completed' ? 'Gotowe do druku'
    : job?.status === 'failed' ? 'Nie udało się wygenerować'
      : job?.status === 'slicing' ? 'Magik pracuje'
        : job?.status === 'queued' ? 'W kolejce'
          : jobQuery.isError ? 'Utracono połączenie' : 'Czeka na model';
  const statusColor = job?.status === 'failed' || jobQuery.isError ? colors.red
    : job?.status === 'completed' ? colors.mint : colors.orange;

  return (
    <View style={[styles.screen, { paddingTop: Platform.OS === 'web' ? Math.max(67, insets.top) : insets.top }]}>
      <ScrollView contentContainerStyle={[styles.content, { paddingBottom: Math.max(34, insets.bottom) + 24 }]} keyboardShouldPersistTaps="handled">
        <View style={styles.topbar}>
          <View style={styles.brand}>
            <View style={styles.brandMark}><Feather name="box" size={18} color={colors.mint} /></View>
            <Text style={styles.brandName}>CLOUD <Text style={styles.brandLight}>SLICER</Text></Text>
          </View>
          <Pressable style={styles.serverToggle} onPress={() => setServerOpen((open) => !open)} accessibilityLabel="Ustawienia połączenia">
            <View style={[styles.healthDot, { backgroundColor: health.data ? colors.mint : normalizedUrl ? colors.orange : colors.muted }]} />
            <Feather name="sliders" size={16} color={colors.muted} />
          </Pressable>
        </View>

        <View style={styles.intro}>
          <Text style={styles.eyebrow}>PRACOWNIA / SLICING W CHMURZE</Text>
          <Text style={styles.headline}>Od modelu{'\n'}do <Text style={styles.headlineAccent}>gotowego</Text>{'\n'}wydruku.</Text>
          <Text style={styles.introCopy}>Wybierz plik i ustaw parametry. Resztę przygotuje zdalna drukarnia.</Text>
        </View>

        <View style={styles.profileCard}>
          <View style={styles.profileIcon}><Feather name="cpu" size={19} color={colors.mint} /></View>
          <View style={styles.profileText}>
            <Text style={styles.profileLabel}>PROFIL DRUKARKI</Text>
            <Text style={styles.profileName}>Anycubic i3 Mega S</Text>
          </View>
          <View style={styles.nozzle}><Text style={styles.nozzleValue}>0.4</Text><Text style={styles.nozzleLabel}>mm</Text></View>
        </View>

        {serverOpen && <View style={styles.serverPanel}>
          <View style={styles.sectionTitleRow}>
            <Text style={styles.sectionTitle}>Połączenie</Text>
            <Pressable onPress={() => setServerOpen(false)} hitSlop={12}><Feather name="x" size={18} color={colors.muted} /></Pressable>
          </View>
          <Text style={styles.fieldLabel}>ADRES BACKENDU · BEZ /API</Text>
          <TextInput
            testID="backend-url"
            value={baseUrl}
            onChangeText={updateServerUrl}
            placeholder="https://twoj-serwer.example"
            placeholderTextColor={colors.placeholder}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            style={styles.input}
          />
          <Text style={[styles.fieldLabel, { marginTop: 14 }]}>KLUCZ API · OPCJONALNIE</Text>
          <TextInput
            testID="api-key"
            value={apiKey}
            onChangeText={(value) => { void saveApiKey(value); }}
            placeholder="Bearer token"
            placeholderTextColor={colors.placeholder}
            autoCapitalize="none"
            autoCorrect={false}
            secureTextEntry
            style={styles.input}
          />
          <View style={styles.connectionFoot}>
            <Text style={styles.hint}>{health.isLoading ? 'Sprawdzam serwer…' : health.data ? `Serwer: ${health.data.status}` : health.isError ? 'Brak odpowiedzi serwera' : 'Adres zostanie sprawdzony przy pierwszym zadaniu.'}</Text>
            {health.isLoading && <ActivityIndicator size="small" color={colors.mint} />}
            {health.isError && <Pressable onPress={() => void health.refetch()} hitSlop={8}><Feather name="refresh-cw" size={15} color={colors.mint} /></Pressable>}
          </View>
          <Text style={styles.securityNote}>Adres zapisujemy na urządzeniu. Klucz trafia do bezpiecznego schowka (lub pamięci sesji w przeglądarce).</Text>
        </View>}

        <View style={styles.sectionHead}>
          <View><Text style={styles.sectionKicker}>01 / PLIK</Text><Text style={styles.sectionTitle}>Twój model</Text></View>
          {settings.model && <Pressable onPress={() => setSettings((current) => ({ ...current, model: null }))} accessibilityLabel="Usuń wybrany model" hitSlop={10}><Feather name="x-circle" size={20} color={colors.muted} /></Pressable>}
        </View>
        <Pressable testID="pick-model" onPress={() => void chooseModel()} style={({ pressed }) => [styles.filePicker, pressed && styles.pressed]}>
          <View style={styles.fileIcon}><Feather name={settings.model ? 'check' : 'upload-cloud'} size={21} color={colors.mint} /></View>
          <View style={styles.fileCopy}>
            <Text numberOfLines={1} style={styles.fileName}>{settings.model?.name || 'Wybierz plik 3D'}</Text>
            <Text style={styles.fileHint}>{settings.model ? `${settings.model.size ? `${(settings.model.size / 1048576).toFixed(1)} MB · ` : ''}zapisany lokalnie` : 'STL lub 3MF · z pamięci urządzenia'}</Text>
          </View>
          <Feather name="arrow-up-right" size={17} color={colors.muted} />
        </Pressable>

        <View style={styles.sectionHead}>
          <View><Text style={styles.sectionKicker}>02 / PARAMETRY</Text><Text style={styles.sectionTitle}>Ustawienia druku</Text></View>
          <Text style={styles.localBadge}>LOKALNIE</Text>
        </View>
        <View style={styles.configCard}>
          <View style={styles.configBlock}>
            <View style={styles.labelRow}><Text style={styles.fieldLabel}>MATERIAŁ</Text><Text style={styles.valueHint}>{settings.material === 'PLA' ? 'łatwy start' : 'odporniejszy'}</Text></View>
            <Choice styles={styles} value={settings.material} options={['PLA', 'PETG']} onChange={(material) => setSettings((current) => ({ ...current, material }))} />
          </View>
          <View style={styles.configBlock}>
            <View style={styles.labelRow}><Text style={styles.fieldLabel}>WYSOKOŚĆ WARSTWY</Text><Text style={styles.valueHint}>mniej = gładszy detal</Text></View>
            <Choice styles={styles} value={settings.layer} options={['0.16', '0.20', '0.28']} onChange={(layer) => setSettings((current) => ({ ...current, layer }))} />
            <Text style={styles.unitHint}>MILIMETRY</Text>
          </View>
          <View style={styles.configBlock}>
            <View style={styles.labelRow}><Text style={styles.fieldLabel}>WYPEŁNIENIE</Text><Text style={styles.valueHint}>wytrzymałość / czas</Text></View>
            <Choice styles={styles} value={settings.infill} options={[15, 40, 80]} onChange={(infill) => setSettings((current) => ({ ...current, infill }))} />
            <Text style={styles.unitHint}>PROCENT</Text>
          </View>
          <View style={styles.supportRow}>
            <View style={styles.supportIcon}><Feather name="git-branch" size={17} color={colors.mint} /></View>
            <View style={styles.supportCopy}><Text style={styles.supportTitle}>Podpory</Text><Text style={styles.supportHint}>Dla przewieszeń i trudnych kształtów</Text></View>
            <Switch
              testID="supports-toggle"
              value={settings.supports}
              onValueChange={(supports) => setSettings((current) => ({ ...current, supports }))}
              trackColor={{ false: colors.track, true: colors.trackActive }}
              thumbColor={settings.supports ? colors.mint : colors.switchOff}
            />
          </View>
        </View>

        <View style={styles.sectionHead}>
          <View><Text style={styles.sectionKicker}>03 / GENEROWANIE</Text><Text style={styles.sectionTitle}>Postęp w chmurze</Text></View>
          {jobId ? <Pressable onPress={clearJob} accessibilityLabel="Wyczyść zadanie" hitSlop={10}><Feather name="rotate-ccw" size={18} color={colors.muted} /></Pressable> : null}
        </View>
        <View style={styles.jobCard}>
          <View style={styles.jobTop}>
            <View style={[styles.statusOrb, { borderColor: `${statusColor}66` }]}>
              {busy ? <ActivityIndicator size="small" color={statusColor} /> : <View style={[styles.statusCore, { backgroundColor: statusColor }]} />}
            </View>
            <View style={styles.jobTitleWrap}>
              <Text style={styles.jobTitle}>{stateTitle}</Text>
              <Text style={styles.jobMessage} numberOfLines={2}>
                {nativeUploading ? 'Przesyłam model bezpośrednio do skonfigurowanego serwera…' : submitError || (jobQuery.isError ? 'Nie mogę pobrać aktualnego stanu. Sprawdź połączenie z serwerem.' : job?.message || (settings.model ? 'Model jest gotowy do wysłania.' : 'Wybierz model, aby przygotować zadanie.'))}
              </Text>
            </View>
            {job && (job.status === 'queued' || job.status === 'slicing') && <Text style={styles.progressNumber}>{Math.round(displayProgress)}%</Text>}
          </View>
          {jobId ? <>
            <View style={styles.progressTrack}><View style={[styles.progressFill, { width: `${job?.status === 'completed' ? 100 : displayProgress}%` }]} /></View>
            <View style={styles.phaseRow}>
              <Text style={styles.phaseText}>{job?.phase || (jobQuery.isLoading ? 'Łączenie z drukarnią' : 'Oczekiwanie na aktualizację')}</Text>
              <Text style={styles.phaseText}>{job?.status === 'completed' ? 'ZAKOŃCZONO' : job?.status === 'failed' ? 'BŁĄD' : 'AKTUALIZACJA NA ŻYWO'}</Text>
            </View>
          </> : <View style={styles.emptyProgress}><Feather name="cloud" size={15} color={colors.muted} /><Text style={styles.emptyProgressText}>Status zadania pojawi się tutaj</Text></View>}
          {jobQuery.isError && <Pressable style={styles.retryLink} onPress={() => void jobQuery.refetch()}>
            <Text style={styles.retryText}>PONÓW SPRAWDZANIE</Text><Feather name="refresh-cw" size={14} color={colors.mint} />
          </Pressable>}
          {job?.status === 'failed' && <Pressable style={styles.retryLink} onPress={() => void submit()}><Text style={styles.retryText}>SPRÓBUJ PONOWNIE</Text><Feather name="arrow-right" size={14} color={colors.mint} /></Pressable>}
          {job?.status === 'completed' && <Pressable testID="download-gcode" onPress={() => void deliverGcode()} disabled={downloadBusy} style={({ pressed }) => [styles.downloadButton, pressed && styles.pressed, downloadBusy && styles.disabledButton]}>
            {downloadBusy ? <ActivityIndicator color={colors.bg} /> : <Feather name={Platform.OS === 'web' ? 'download' : 'share'} size={18} color={colors.bg} />}
            <Text style={styles.downloadText}>{downloadBusy ? 'PRZYGOTOWUJĘ PLIK' : Platform.OS === 'web' ? 'POBIERZ G-CODE' : 'ZAPISZ LUB UDOSTĘPNIJ'}</Text>
          </Pressable>}
        </View>

        <Pressable
          testID="start-slicing"
          onPress={() => void submit()}
          disabled={busy}
          style={({ pressed }) => [styles.primaryButton, (!canStart || busy) && styles.primaryDisabled, pressed && canStart && styles.pressed]}
        >
          {busy ? <ActivityIndicator color={colors.bg} /> : <Feather name="zap" size={18} color={colors.bg} />}
          <Text style={styles.primaryText}>{busy ? 'MAGIK PRACUJE…' : 'URUCHOM MAGIKA (GENERUJ G-CODE)'}</Text>
          {!busy && <Feather name="arrow-up-right" size={17} color={colors.bg} />}
        </Pressable>
        <Text style={styles.privacyLine}><Feather name="lock" size={11} color={colors.muted} /> Model trafia bezpośrednio do skonfigurowanego serwera.</Text>
        <View style={styles.footer}><Text style={styles.footerName}>CLOUD SLICER</Text><Text style={styles.footerCopy}>PRZYGOTOWANY DLA TWOJEJ PRACOWNI</Text></View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { width: '100%', maxWidth: 560, alignSelf: 'center', paddingHorizontal: 22 },
  topbar: { height: 52, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  brand: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  brandMark: { width: 32, height: 32, borderRadius: 10, backgroundColor: '#20372e', alignItems: 'center', justifyContent: 'center' },
  brandName: { color: colors.text, fontSize: 12, fontWeight: '800', letterSpacing: 2.2 },
  brandLight: { color: colors.muted, fontWeight: '500' },
  serverToggle: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 10 },
  healthDot: { width: 7, height: 7, borderRadius: 4 },
  intro: { paddingTop: 29, paddingBottom: 25 },
  eyebrow: { color: colors.mint, fontSize: 9, letterSpacing: 2, fontWeight: '800', marginBottom: 14 },
  headline: { color: colors.text, fontSize: 43, lineHeight: 46, letterSpacing: -1.9, fontWeight: '700' },
  headlineAccent: { color: colors.mint },
  introCopy: { color: colors.muted, fontSize: 13, lineHeight: 20, maxWidth: 300, marginTop: 14 },
  profileCard: { backgroundColor: colors.panel, borderColor: colors.line, borderWidth: 1, borderRadius: 16, padding: 15, flexDirection: 'row', alignItems: 'center', marginBottom: 29 },
  profileIcon: { width: 38, height: 38, borderRadius: 12, backgroundColor: '#20372e', alignItems: 'center', justifyContent: 'center', marginRight: 12 },
  profileText: { flex: 1 },
  profileLabel: { color: colors.muted, fontSize: 8, letterSpacing: 1.7, fontWeight: '700', marginBottom: 4 },
  profileName: { color: colors.text, fontSize: 14, fontWeight: '600' },
  nozzle: { borderLeftWidth: 1, borderLeftColor: colors.line, paddingLeft: 14, alignItems: 'center', flexDirection: 'row', gap: 4 },
  nozzleValue: { color: colors.mint, fontSize: 15, fontWeight: '700' },
  nozzleLabel: { color: colors.muted, fontSize: 10 },
  sectionHead: { flexDirection: 'row', alignItems: 'flex-end', justifyContent: 'space-between', marginBottom: 12, marginTop: 1 },
  sectionKicker: { color: colors.muted, fontSize: 8, letterSpacing: 1.7, fontWeight: '700', marginBottom: 5 },
  sectionTitle: { color: colors.text, fontSize: 19, fontWeight: '600', letterSpacing: -0.4 },
  localBadge: { color: colors.mint, fontSize: 8, letterSpacing: 1.1, fontWeight: '800', paddingBottom: 4 },
  filePicker: { minHeight: 75, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 14, backgroundColor: colors.panel, borderColor: colors.line, borderWidth: 1, borderRadius: 15, marginBottom: 26 },
  pressed: { opacity: 0.76 },
  fileIcon: { width: 40, height: 40, backgroundColor: '#20372e', borderRadius: 12, alignItems: 'center', justifyContent: 'center', marginRight: 12 },
  fileCopy: { flex: 1, paddingRight: 6 },
  fileName: { color: colors.text, fontSize: 13, fontWeight: '600' },
  fileHint: { color: colors.muted, fontSize: 10, marginTop: 5 },
  configCard: { backgroundColor: colors.panel, borderColor: colors.line, borderWidth: 1, borderRadius: 16, paddingHorizontal: 15, marginBottom: 28 },
  configBlock: { paddingTop: 16, paddingBottom: 14, borderBottomWidth: 1, borderBottomColor: colors.line },
  labelRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 },
  fieldLabel: { color: colors.muted, fontSize: 9, letterSpacing: 1.2, fontWeight: '800' },
  valueHint: { color: '#65776e', fontSize: 9 },
  choiceRow: { flexDirection: 'row', gap: 7 },
  choice: { flex: 1, height: 38, alignItems: 'center', justifyContent: 'center', borderRadius: 10, backgroundColor: colors.raised, borderWidth: 1, borderColor: 'transparent' },
  choiceActive: { backgroundColor: '#20372e', borderColor: '#328467' },
  choiceText: { color: colors.muted, fontSize: 12, fontWeight: '600' },
  choiceTextActive: { color: colors.mint, fontWeight: '700' },
  unitHint: { color: '#65776e', fontSize: 8, letterSpacing: 1, marginTop: 8 },
  supportRow: { minHeight: 68, flexDirection: 'row', alignItems: 'center', paddingVertical: 10 },
  supportIcon: { width: 33, height: 33, backgroundColor: '#20372e', borderRadius: 10, alignItems: 'center', justifyContent: 'center', marginRight: 10 },
  supportCopy: { flex: 1 },
  supportTitle: { color: colors.text, fontSize: 12, fontWeight: '600' },
  supportHint: { color: colors.muted, fontSize: 9, marginTop: 4 },
  jobCard: { backgroundColor: colors.panel, borderColor: colors.line, borderWidth: 1, borderRadius: 16, padding: 15, marginBottom: 14 },
  jobTop: { flexDirection: 'row', alignItems: 'center' },
  statusOrb: { width: 38, height: 38, borderRadius: 19, borderWidth: 1, alignItems: 'center', justifyContent: 'center', marginRight: 12 },
  statusCore: { width: 9, height: 9, borderRadius: 6 },
  jobTitleWrap: { flex: 1 },
  jobTitle: { color: colors.text, fontSize: 13, fontWeight: '700' },
  jobMessage: { color: colors.muted, fontSize: 10, lineHeight: 15, marginTop: 4 },
  progressNumber: { color: colors.mint, fontSize: 13, fontWeight: '700', marginLeft: 8 },
  progressTrack: { height: 4, borderRadius: 4, backgroundColor: '#34413b', overflow: 'hidden', marginTop: 18 },
  progressFill: { height: 4, backgroundColor: colors.mint, borderRadius: 4 },
  phaseRow: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 9 },
  phaseText: { color: colors.muted, fontSize: 8, letterSpacing: 0.6 },
  emptyProgress: { flexDirection: 'row', gap: 8, alignItems: 'center', borderTopWidth: 1, borderTopColor: colors.line, marginTop: 14, paddingTop: 13 },
  emptyProgressText: { color: colors.muted, fontSize: 10 },
  retryLink: { marginTop: 14, alignSelf: 'flex-start', flexDirection: 'row', alignItems: 'center', gap: 7 },
  retryText: { color: colors.mint, fontSize: 9, letterSpacing: 1.1, fontWeight: '800' },
  downloadButton: { marginTop: 15, height: 46, borderRadius: 12, backgroundColor: colors.mint, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 9 },
  downloadText: { color: colors.bg, fontSize: 10, letterSpacing: 1.1, fontWeight: '900' },
  disabledButton: { opacity: 0.6 },
  primaryButton: { minHeight: 58, backgroundColor: colors.mint, borderRadius: 15, paddingHorizontal: 16, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 9 },
  primaryDisabled: { backgroundColor: '#286c53' },
  primaryText: { color: colors.bg, fontSize: 10, fontWeight: '900', letterSpacing: 0.7, flexShrink: 1, textAlign: 'center' },
  privacyLine: { color: colors.muted, fontSize: 9, textAlign: 'center', marginTop: 12, flexDirection: 'row' },
  footer: { borderTopWidth: 1, borderTopColor: colors.line, marginTop: 31, paddingTop: 16, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  footerName: { color: '#5d6b64', fontSize: 8, letterSpacing: 1.4, fontWeight: '800' },
  footerCopy: { color: '#5d6b64', fontSize: 7, letterSpacing: 1 },
  serverPanel: { backgroundColor: colors.panel, borderColor: colors.line, borderWidth: 1, borderRadius: 16, padding: 15, marginBottom: 25 },
  sectionTitleRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 17 },
  input: { height: 44, color: colors.text, backgroundColor: colors.raised, borderWidth: 1, borderColor: colors.line, borderRadius: 10, paddingHorizontal: 12, fontSize: 12, marginTop: 7 },
  connectionFoot: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 12 },
  hint: { color: colors.muted, fontSize: 9, flex: 1 },
  securityNote: { color: '#68786f', fontSize: 9, lineHeight: 14, marginTop: 10 },
});
