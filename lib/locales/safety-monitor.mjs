const keys = [
  'Show safety-check model usage in Request Events (Beta)',
  'Off by default. Independently controls whether estimated background safety-check usage is included in Usage and Request Events.',
  'Safety', 'est.', 'Stage 2', 'Stage 3', 'Trigger reason', 'Trajectory characters', 'Started after Stage 2 failed',
  'Global default model', 'Translation model', 'Prompt enhancer model', 'No model configured',
  'Used for thinking translation, activity summaries, and sidebar conversation titles.',
  'The configured model is unavailable. Choose another model.'
];

const translations = {
  fr: [
    'Afficher l’utilisation du modèle de contrôle de sécurité dans les événements de requête (bêta)',
    'Désactivé par défaut. Contrôle indépendamment l’inclusion de la consommation estimée des contrôles de sécurité en arrière-plan dans l’utilisation et les événements de requête.',
    'Sécurité', 'estim.', 'Étape 2', 'Étape 3', 'Motif du déclenchement', 'Caractères de la trajectoire', 'Lancé après l’échec de l’étape 2',
    'Modèle global par défaut', 'Modèle de traduction', 'Modèle d’amélioration des invites', 'Aucun modèle configuré',
    'Sert à traduire le raisonnement, les résumés d’activité et les titres des conversations dans la barre latérale.',
    'Le modèle configuré est indisponible. Choisissez un autre modèle.'
  ],
  ja: [
    'リクエストイベントに安全チェックモデルの使用量を表示する (Beta)',
    '既定ではオフです。バックグラウンドの安全チェックの推定消費を、利用状況とリクエストイベントに含めるかを個別に切り替えます。',
    '安全チェック', '推定', '第2段階', '第3段階', '発動理由', '軌跡の文字数', '第2段階の失敗後に開始',
    '全体の既定モデル', '翻訳モデル', 'プロンプト改善モデル', 'モデル未設定',
    '思考、アクティビティの要約、サイドバーの会話タイトルの翻訳に使用します。',
    '設定されたモデルを利用できません。別のモデルを選択してください。'
  ],
  ko: [
    '요청 이벤트에 안전 검사 모델 사용량 표시 (베타)',
    '기본값은 꺼짐입니다. 백그라운드 안전 검사의 예상 소비를 사용량과 요청 이벤트에 포함할지 따로 제어합니다.',
    '안전 검사', '추정', '2단계', '3단계', '실행 사유', '궤적 문자 수', '2단계 실패 후 시작',
    '전역 기본 모델', '번역 모델', '프롬프트 개선 모델', '설정된 모델 없음',
    '사고 과정, 활동 요약, 사이드바 대화 제목의 번역에 사용합니다.',
    '설정된 모델을 사용할 수 없습니다. 다른 모델을 선택하세요.'
  ],
  de: [
    'Nutzung des Sicherheitsprüfmodells in Anfrageereignissen anzeigen (Beta)',
    'Standardmäßig aus. Legt unabhängig fest, ob der geschätzte Verbrauch der Sicherheitsprüfungen im Hintergrund in Nutzung und Anfrageereignissen erscheint.',
    'Sicherheit', 'geschätzt', 'Stufe 2', 'Stufe 3', 'Auslösegrund', 'Zeichen im Verlauf', 'Nach Fehlschlag von Stufe 2 gestartet',
    'Globales Standardmodell', 'Übersetzungsmodell', 'Modell zur Prompt-Verbesserung', 'Kein Modell konfiguriert',
    'Übersetzt Gedankengänge, Aktivitätszusammenfassungen und Konversationstitel in der Seitenleiste.',
    'Das konfigurierte Modell ist nicht verfügbar. Wähle ein anderes Modell.'
  ],
  es: [
    'Mostrar el uso del modelo de comprobación de seguridad en los eventos de solicitud (beta)',
    'Desactivado de forma predeterminada. Controla por separado si el consumo estimado de las comprobaciones de seguridad en segundo plano se incluye en el uso y los eventos de solicitud.',
    'Seguridad', 'est.', 'Etapa 2', 'Etapa 3', 'Motivo de activación', 'Caracteres de la trayectoria', 'Inicio tras fallar la etapa 2',
    'Modelo global predeterminado', 'Modelo de traducción', 'Modelo de mejora de instrucciones', 'Ningún modelo configurado',
    'Traduce el razonamiento, los resúmenes de actividad y los títulos de conversación de la barra lateral.',
    'El modelo configurado no está disponible. Elige otro modelo.'
  ],
  ru: [
    'Показывать расход модели проверки безопасности в событиях запросов (бета)',
    'По умолчанию выключено. Отдельно управляет тем, учитывается ли предполагаемый расход фоновых проверок безопасности в статистике использования и событиях запросов.',
    'Безопасность', 'оценка', 'Этап 2', 'Этап 3', 'Причина запуска', 'Символы в траектории', 'Запуск после сбоя этапа 2',
    'Общая модель по умолчанию', 'Модель перевода', 'Модель улучшения запроса', 'Модель не настроена',
    'Переводит рассуждения, сводки действий и заголовки бесед на боковой панели.',
    'Настроенная модель недоступна. Выберите другую модель.'
  ],
  vi: [
    'Hiển thị mức sử dụng mô hình kiểm tra an toàn trong sự kiện yêu cầu (Beta)',
    'Mặc định tắt. Điều khiển riêng việc có tính mức tiêu hao ước tính của kiểm tra an toàn chạy nền vào thống kê sử dụng và sự kiện yêu cầu hay không.',
    'An toàn', 'ước tính', 'Giai đoạn 2', 'Giai đoạn 3', 'Lý do kích hoạt', 'Số ký tự trong chuỗi hoạt động', 'Bắt đầu sau khi giai đoạn 2 thất bại',
    'Mô hình mặc định chung', 'Mô hình dịch', 'Mô hình cải thiện câu lệnh', 'Chưa cấu hình mô hình',
    'Dùng để dịch phần suy luận, tóm tắt hoạt động và tiêu đề cuộc trò chuyện ở thanh bên.',
    'Mô hình đã cấu hình không khả dụng. Hãy chọn mô hình khác.'
  ],
  'pt-BR': [
    'Mostrar o uso do modelo de verificação de segurança nos eventos de solicitação (Beta)',
    'Desativado por padrão. Controla separadamente se o consumo estimado das verificações de segurança em segundo plano entra no uso e nos eventos de solicitação.',
    'Segurança', 'estim.', 'Etapa 2', 'Etapa 3', 'Motivo do acionamento', 'Caracteres da trajetória', 'Iniciada após falha na etapa 2',
    'Modelo padrão global', 'Modelo de tradução', 'Modelo de aprimoramento de prompts', 'Nenhum modelo configurado',
    'Traduz o raciocínio, os resumos de atividade e os títulos de conversas na barra lateral.',
    'O modelo configurado está indisponível. Escolha outro modelo.'
  ],
  tr: [
    'İstek olaylarında güvenlik denetimi modelinin kullanımını göster (Beta)',
    'Varsayılan olarak kapalıdır. Arka plan güvenlik denetimlerinin tahmini tüketiminin kullanım ve istek olaylarına dahil edilip edilmeyeceğini ayrı olarak kontrol eder.',
    'Güvenlik', 'tahmini', '2. aşama', '3. aşama', 'Tetiklenme nedeni', 'İşlem dizisindeki karakter sayısı', '2. aşama başarısız olduktan sonra başladı',
    'Genel varsayılan model', 'Çeviri modeli', 'İstem iyileştirme modeli', 'Model yapılandırılmadı',
    'Düşünme adımlarını, etkinlik özetlerini ve kenar çubuğundaki konuşma başlıklarını çevirmek için kullanılır.',
    'Yapılandırılan model kullanılamıyor. Başka bir model seçin.'
  ],
  th: [
    'แสดงการใช้งานโมเดลตรวจสอบความปลอดภัยในเหตุการณ์คำขอ (เบต้า)',
    'ปิดโดยค่าเริ่มต้น ควบคุมแยกต่างหากว่าจะรวมการใช้โดยประมาณจากการตรวจสอบความปลอดภัยเบื้องหลังไว้ในการใช้งานและเหตุการณ์คำขอหรือไม่',
    'ความปลอดภัย', 'โดยประมาณ', 'ขั้นที่ 2', 'ขั้นที่ 3', 'เหตุผลที่เริ่มตรวจสอบ', 'จำนวนอักขระในลำดับการทำงาน', 'เริ่มหลังจากขั้นที่ 2 ล้มเหลว',
    'โมเดลเริ่มต้นโดยรวม', 'โมเดลแปลภาษา', 'โมเดลปรับปรุงพรอมต์', 'ยังไม่ได้กำหนดโมเดล',
    'ใช้แปลการให้เหตุผล สรุปกิจกรรม และชื่อบทสนทนาในแถบด้านข้าง',
    'โมเดลที่กำหนดไว้ใช้งานไม่ได้ โปรดเลือกโมเดลอื่น'
  ]
};

export function safetyMonitorUiEntries(language) {
  const values = translations[language];
  return values ? Object.fromEntries(keys.map((key, index) => [key, values[index]])) : {};
}

const dynamicPatterns = [
  [
    '^Background checks are cascading: in the last (\\d+) hours, (.+)\\. Continuing may cause frequent stalls\\.$',
    {
      fr: 'Les contrôles en arrière-plan s’enchaînent : ces $1 dernières heures, $2. Continuer pourrait provoquer des blocages fréquents.',
      ja: 'バックグラウンド検査が連鎖的に発生しています。直近 $1 時間で $2。このまま操作を続けると、頻繁に止まる可能性があります。',
      ko: '백그라운드 검사가 연달아 발생하고 있습니다. 최근 $1시간 동안 $2. 계속하면 자주 멈출 수 있습니다.',
      de: 'Hintergrundprüfungen häufen sich: In den letzten $1 Stunden $2. Wenn du weitermachst, kann es häufig zu Verzögerungen kommen.',
      es: 'Las comprobaciones en segundo plano se están encadenando: en las últimas $1 horas, $2. Seguir podría provocar bloqueos frecuentes.',
      ru: 'Фоновые проверки идут одна за другой: за последние $1 ч — $2. Если продолжить, работа может часто зависать.',
      vi: 'Các lượt kiểm tra chạy nền đang dồn dập: trong $1 giờ qua, $2. Nếu tiếp tục, công việc có thể bị treo liên tục.',
      'pt-BR': 'As verificações em segundo plano estão em cascata: nas últimas $1 horas, $2. Continuar pode causar travamentos frequentes.',
      tr: 'Arka plan denetimleri zincirleme ilerliyor: son $1 saatte $2. Devam etmek sık sık takılmaya yol açabilir.',
      th: 'การตรวจสอบเบื้องหลังกำลังเกิดต่อเนื่องกัน ในช่วง $1 ชั่วโมงล่าสุดมี $2 หากทำต่ออาจถูกทำให้ชะงักบ่อยขึ้น'
    }
  ],
  [
    '^Heavy background reviews are very frequent: (\\d+) in the last (\\d+) minutes and about (\\d+)K characters in 15 minutes\\. Quota is draining quickly\\.$',
    {
      fr: 'Les revues approfondies en arrière-plan sont très fréquentes : $1 en $2 dernières minutes et environ $3 K caractères en 15 minutes. Le quota s’épuise vite.',
      ja: 'バックグラウンドの詳細レビューが非常に頻繁です。直近 $2 分で $1 回、15 分間で約 $3 千文字。枠の消費が速くなっています。',
      ko: '백그라운드 심층 검토가 매우 잦습니다. 최근 $2분 동안 $1회, 15분간 약 $3천 자입니다. 할당량이 빠르게 소모됩니다.',
      de: 'Tiefenprüfungen im Hintergrund laufen sehr häufig: $1 in den letzten $2 Minuten und etwa $3 Tsd. Zeichen in 15 Minuten. Das Kontingent ist schnell aufgebraucht.',
      es: 'Las revisiones profundas en segundo plano son muy frecuentes: $1 en los últimos $2 minutos y unos $3 mil caracteres en 15 minutos. La cuota se agota rápido.',
      ru: 'Глубокие проверки в фоне идут очень часто: $1 за последние $2 мин и около $3 тыс. символов за 15 мин. Лимит расходуется быстро.',
      vi: 'Các lượt rà soát chuyên sâu chạy nền diễn ra rất thường xuyên: $1 lượt trong $2 phút qua và khoảng $3 nghìn ký tự trong 15 phút. Hạn mức đang cạn nhanh.',
      'pt-BR': 'As revisões detalhadas em segundo plano estão muito frequentes: $1 nos últimos $2 minutos e cerca de $3 mil caracteres em 15 minutos. A cota está acabando rápido.',
      tr: 'Arka plan ayrıntılı incelemeleri çok sık: son $2 dakikada $1 ve 15 dakikada yaklaşık $3 bin karakter. Kota hızla tükeniyor.',
      th: 'การทบทวนเชิงลึกเบื้องหลังเกิดขึ้นบ่อยมาก ใน $2 นาทีล่าสุดมี $1 ครั้ง และประมาณ $3 พันอักขระใน 15 นาที โควตากำลังหมดเร็ว'
    }
  ],
  [
    '^Heavy background reviews increased: (\\d+) in the last (\\d+) minutes and (\\d+) in (\\d+) hours\\. Quota will drain faster\\.$',
    {
      fr: 'Les revues approfondies en arrière-plan augmentent : $1 en $2 dernières minutes et $3 en $4 heures. Le quota s’épuisera plus vite.',
      ja: 'バックグラウンドの詳細レビューが増えています。直近 $2 分で $1 回、$4 時間で $3 回。枠の消費が速まります。',
      ko: '백그라운드 심층 검토가 늘었습니다. 최근 $2분 동안 $1회, $4시간 동안 $3회입니다. 할당량이 더 빠르게 소모됩니다.',
      de: 'Tiefenprüfungen im Hintergrund nehmen zu: $1 in den letzten $2 Minuten und $3 in $4 Stunden. Das Kontingent wird schneller aufgebraucht.',
      es: 'Las revisiones profundas en segundo plano aumentaron: $1 en los últimos $2 minutos y $3 en $4 horas. La cuota se agotará más rápido.',
      ru: 'Глубоких проверок в фоне стало больше: $1 за последние $2 мин и $3 за $4 ч. Лимит будет расходоваться быстрее.',
      vi: 'Các lượt rà soát chuyên sâu chạy nền đã tăng: $1 trong $2 phút qua và $3 trong $4 giờ. Hạn mức sẽ cạn nhanh hơn.',
      'pt-BR': 'As revisões detalhadas em segundo plano aumentaram: $1 nos últimos $2 minutos e $3 em $4 horas. A cota vai acabar mais rápido.',
      tr: 'Arka plan ayrıntılı incelemeleri arttı: son $2 dakikada $1 ve $4 saatte $3. Kota daha hızlı tükenecek.',
      th: 'การทบทวนเชิงลึกเบื้องหลังเพิ่มขึ้น ใน $2 นาทีล่าสุดมี $1 ครั้ง และใน $4 ชั่วโมงมี $3 ครั้ง โควตาจะหมดเร็วขึ้น'
    }
  ],
  [
    '^Routine checks used (\\d+) of about (\\d+) in the last (\\d+) hours, close to the limit\\. More activity may trigger rate limits\\.$',
    {
      fr: 'Les contrôles courants ont utilisé $1 sur environ $2 ces $3 dernières heures, proche de la limite. Continuer pourrait déclencher des limitations.',
      ja: '直近 $3 時間の通常チェックは約 $2 回中 $1 回を使い、上限に近づいています。続けると制限される場合があります。',
      ko: '최근 $3시간 동안 일반 검사가 약 $2회 중 $1회 사용되어 한도에 가깝습니다. 계속하면 속도 제한이 걸릴 수 있습니다.',
      de: 'Regelmäßige Prüfungen haben in den letzten $3 Stunden $1 von etwa $2 genutzt und nähern sich dem Limit. Weitere Aktivität kann Ratenbegrenzungen auslösen.',
      es: 'Las comprobaciones rutinarias usaron $1 de unas $2 en las últimas $3 horas, cerca del límite. Más actividad puede provocar limitaciones.',
      ru: 'Обычные проверки израсходовали $1 из примерно $2 за последние $3 ч — близко к лимиту. Дальнейшая активность может вызвать ограничения.',
      vi: 'Trong $3 giờ qua, kiểm tra thường đã dùng $1 trên khoảng $2 lượt, gần chạm hạn mức. Tiếp tục có thể bị giới hạn.',
      'pt-BR': 'As verificações rotineiras usaram $1 de cerca de $2 nas últimas $3 horas, perto do limite. Mais atividade pode acionar limitações.',
      tr: 'Son $3 saatte rutin denetimler yaklaşık $2 denetimden $1 tanesini kullandı, sınıra yaklaşıldı. Devam etmek hız sınırlarına yol açabilir.',
      th: 'ใน $3 ชั่วโมงล่าสุด การตรวจสอบทั่วไปใช้ไป $1 จากประมาณ $2 ครั้ง ใกล้ถึงขีดจำกัดแล้ว หากทำต่ออาจถูกจำกัดอัตรา'
    }
  ],
  [
    '^(\\d+) background checks were rate-limited in the last (\\d+) hours\\. More activity may be stalled more often\\.$',
    {
      fr: '$1 contrôles en arrière-plan ont été limités ces $2 dernières heures. Continuer peut entraîner des blocages plus fréquents.',
      ja: '直近 $2 時間で $1 回のバックグラウンド検査が制限されました。続けると、より頻繁に止まる可能性があります。',
      ko: '최근 $2시간 동안 백그라운드 검사 $1건이 속도 제한을 받았습니다. 계속하면 더 자주 멈출 수 있습니다.',
      de: '$1 Hintergrundprüfungen wurden in den letzten $2 Stunden begrenzt. Weitere Aktivität kann häufiger blockiert werden.',
      es: '$1 comprobaciones en segundo plano fueron limitadas en las últimas $2 horas. Más actividad puede bloquearse con más frecuencia.',
      ru: '$1 фоновых проверок были ограничены за последние $2 ч. Дальнейшая активность может чаще блокироваться.',
      vi: 'Trong $2 giờ qua có $1 lượt kiểm tra chạy nền bị giới hạn. Tiếp tục có thể bị chặn thường xuyên hơn.',
      'pt-BR': '$1 verificações em segundo plano foram limitadas nas últimas $2 horas. Mais atividade pode ficar travada com mais frequência.',
      tr: 'Son $2 saatte $1 arka plan denetimi sınırlandı. Devam etmek daha sık takılmaya yol açabilir.',
      th: 'ในช่วง $2 ชั่วโมงล่าสุดมีการตรวจสอบเบื้องหลัง $1 ครั้งถูกจำกัดอัตรา หากทำต่ออาจถูกทำให้ชะงักบ่อยขึ้น'
    }
  ],
  [
    '^Background checks are running normally: (\\d+) routine checks and (\\d+) heavy reviews in the last (\\d+) hours, with no rate limiting\\.$',
    {
      fr: 'Les contrôles en arrière-plan fonctionnent normalement : $1 contrôles rapides et $2 revues approfondies ces $3 dernières heures, sans limitation.',
      ja: 'バックグラウンド検査は正常に動作しています。直近 $3 時間でクイックチェック $1 回、詳細レビュー $2 回で、制限はありません。',
      ko: '백그라운드 검사가 정상적으로 동작합니다. 최근 $3시간 동안 빠른 검사 $1회, 심층 검토 $2회였으며 속도 제한은 없습니다.',
      de: 'Hintergrundprüfungen laufen normal: $1 Schnellprüfungen und $2 Tiefenprüfungen in den letzten $3 Stunden, ohne Begrenzung.',
      es: 'Las comprobaciones en segundo plano funcionan con normalidad: $1 comprobaciones rápidas y $2 revisiones profundas en las últimas $3 horas, sin limitaciones.',
      ru: 'Фоновые проверки работают нормально: за последние $3 ч — $1 быстрых проверок и $2 глубоких, без ограничений.',
      vi: 'Kiểm tra chạy nền đang hoạt động bình thường: trong $3 giờ qua có $1 lượt kiểm tra nhanh và $2 lượt rà soát chuyên sâu, không bị giới hạn.',
      'pt-BR': 'As verificações em segundo plano estão funcionando normalmente: $1 verificações rápidas e $2 revisões detalhadas nas últimas $3 horas, sem limitações.',
      tr: 'Arka plan denetimleri normal çalışıyor: son $3 saatte $1 hızlı denetim ve $2 ayrıntılı inceleme var, sınırlama yok.',
      th: 'การตรวจสอบเบื้องหลังทำงานปกติ ใน $3 ชั่วโมงล่าสุดมีการตรวจสอบเร็ว $1 ครั้งและการทบทวนเชิงลึก $2 ครั้ง ไม่มีการจำกัดอัตรา'
    }
  ],
  [
    '^No background check events were recorded in the last (\\d+) hours\\.$',
    {
      fr: 'Aucun événement de contrôle en arrière-plan n’a été enregistré ces $1 dernières heures.',
      ja: '直近 $1 時間にバックグラウンド検査の記録はありませんでした。',
      ko: '최근 $1시간 동안 기록된 백그라운드 검사 이벤트가 없습니다.',
      de: 'In den letzten $1 Stunden wurden keine Hintergrundprüfungen aufgezeichnet.',
      es: 'No se registraron eventos de comprobación en segundo plano en las últimas $1 horas.',
      ru: 'За последние $1 ч события фоновых проверок не записывались.',
      vi: 'Không có sự kiện kiểm tra chạy nền nào được ghi trong $1 giờ qua.',
      'pt-BR': 'Nenhum evento de verificação em segundo plano foi registrado nas últimas $1 horas.',
      tr: 'Son $1 saatte arka plan denetimi olayı kaydedilmedi.',
      th: 'ไม่มีการบันทึกเหตุการณ์ตรวจสอบเบื้องหลังในช่วง $1 ชั่วโมงล่าสุด'
    }
  ],
  [
    '^(\\d+) rate-limited requests$',
    {
      fr: '$1 requêtes limitées',
      ja: '$1 件のリクエストが制限されました',
      ko: '요청 $1건이 제한됨',
      de: '$1 begrenzte Anfragen',
      es: '$1 solicitudes limitadas',
      ru: '$1 запросов с ограничением',
      vi: '$1 yêu cầu bị giới hạn',
      'pt-BR': '$1 solicitações limitadas',
      tr: '$1 sınırlanan istek',
      th: 'คำขอถูกจำกัด $1 รายการ'
    }
  ],
  [
    '^(\\d+) heavy reviews started as a fallback$',
    {
      fr: '$1 revues approfondies lancées en secours',
      ja: '$1 件の詳細レビューが代替として開始されました',
      ko: '심층 검토 $1건이 대체로 시작됨',
      de: '$1 Tiefenprüfungen als Ersatz gestartet',
      es: '$1 revisiones profundas iniciadas como respaldo',
      ru: '$1 глубоких проверок запущено как запасной вариант',
      vi: '$1 lượt rà soát chuyên sâu được khởi động thay thế',
      'pt-BR': '$1 revisões detalhadas iniciadas como alternativa',
      tr: '$1 ayrıntılı inceleme yedek olarak başlatıldı',
      th: 'การทบทวนเชิงลึก $1 ครั้งเริ่มขึ้นแทน'
    }
  ],
  [
    '^(\\d+) heavy reviews clustered abnormally$',
    {
      fr: '$1 revues approfondies regroupées de façon anormale',
      ja: '$1 件の詳細レビューが異常に集中しました',
      ko: '심층 검토 $1건이 비정상적으로 집중됨',
      de: '$1 Tiefenprüfungen ungewöhnlich gehäuft',
      es: '$1 revisiones profundas agrupadas de forma anormal',
      ru: '$1 глубоких проверок аномально сгруппированы',
      vi: '$1 lượt rà soát chuyên sâu tập trung bất thường',
      'pt-BR': '$1 revisões detalhadas agrupadas de forma anormal',
      tr: '$1 ayrıntılı inceleme anormal şekilde yoğunlaştı',
      th: 'การทบทวนเชิงลึก $1 ครั้งกระจุกตัวผิดปกติ'
    }
  ],
  [
    '^Desktop restarts cleared logs (\\d+) times; the (\\d+)-hour ledger above is preserved\\.$',
    {
      fr: 'Les redémarrages du bureau ont effacé les journaux $1 fois ; le relevé des $2 dernières heures affiché ci-dessus a été conservé.',
      ja: 'デスクトップの再起動でログが $1 回消去されましたが、上記 $2 時間分の集計は自動的に保持されています。',
      ko: '데스크톱을 다시 시작하면서 로그가 $1회 지워졌지만, 위의 $2시간 집계는 자동으로 보관되었습니다.',
      de: 'Desktop-Neustarts haben Protokolle $1-mal gelöscht; die Übersicht der letzten $2 Stunden oben wurde automatisch gesichert.',
      es: 'Los reinicios del escritorio borraron los registros $1 veces; el resumen de las últimas $2 horas de arriba se conservó automáticamente.',
      ru: 'При перезапусках настольного приложения журналы очищались $1 раз; сводка за последние $2 ч сохранена автоматически.',
      vi: 'Việc khởi động lại ứng dụng máy tính đã xóa nhật ký $1 lần; bảng tổng hợp $2 giờ ở trên đã được giữ lại tự động.',
      'pt-BR': 'Reinícios do aplicativo de desktop limparam os registros $1 vezes; o resumo das últimas $2 horas acima foi preservado automaticamente.',
      tr: 'Masaüstü yeniden başlatmaları günlükleri $1 kez temizledi; yukarıdaki $2 saatlik özet otomatik olarak korundu.',
      th: 'การรีสตาร์ทแอปเดสก์ท็อปทำให้บันทึกถูกล้างไป $1 ครั้ง ข้อมูลสรุปย้อนหลัง $2 ชั่วโมงด้านบนถูกเก็บสำรองไว้โดยอัตโนมัติ'
    }
  ],
  [
    '^Routine checks \\(last (\\d+) hours\\)$',
    {
      fr: 'Contrôles courants (dernières $1 heures)',
      ja: '通常チェック（直近 $1 時間）',
      ko: '일반 검사(최근 $1시간)',
      de: 'Regelmäßige Prüfungen (letzte $1 Stunden)',
      es: 'Comprobaciones rutinarias (últimas $1 horas)',
      ru: 'Обычные проверки (за $1 ч)',
      vi: 'Kiểm tra thường (trong $1 giờ qua)',
      'pt-BR': 'Verificações rotineiras (últimas $1 horas)',
      tr: 'Rutin denetimler (son $1 saat)',
      th: 'การตรวจสอบทั่วไป ($1 ชั่วโมงล่าสุด)'
    }
  ],
  [
    '^(\\d+) calls$',
    {
      fr: '$1 appels',
      ja: '$1 回',
      ko: '$1회',
      de: '$1 Aufrufe',
      es: '$1 llamadas',
      ru: '$1 вызовов',
      vi: '$1 lượt gọi',
      'pt-BR': '$1 chamadas',
      tr: '$1 çağrı',
      th: '$1 ครั้ง'
    }
  ],
  [
    '^([\\d.]+)% false alarm rate$',
    {
      fr: 'taux de fausses alertes : $1 %',
      ja: '誤判定率 $1%',
      ko: '오탐률 $1%',
      de: 'Fehlalarmrate: $1 %',
      es: 'tasa de falsas alarmas: $1 %',
      ru: 'доля ложных срабатываний: $1 %',
      vi: 'tỷ lệ báo động nhầm: $1%',
      'pt-BR': 'taxa de falsos alarmes: $1%',
      tr: 'yanlış alarm oranı: %$1',
      th: 'อัตราการแจ้งเตือนผิดพลาด: $1%'
    }
  ],
  [
    '^average (.+) characters$',
    {
      fr: 'moyenne de $1 caractères',
      ja: '平均 $1 文字',
      ko: '평균 $1자',
      de: 'Durchschnitt: $1 Zeichen',
      es: 'media de $1 caracteres',
      ru: 'в среднем $1 символов',
      vi: 'trung bình $1 ký tự',
      'pt-BR': 'média de $1 caracteres',
      tr: 'ortalama $1 karakter',
      th: 'เฉลี่ย $1 อักขระ'
    }
  ],
  [
    '^(\\d+) / (\\d+) stream requests$',
    {
      fr: '$1 / $2 requêtes de flux',
      ja: '$1 / $2 件のストリームリクエスト',
      ko: '스트림 요청 $1 / $2건',
      de: '$1 / $2 Streaming-Anfragen',
      es: '$1 / $2 solicitudes de flujo',
      ru: '$1 / $2 потоковых запросов',
      vi: '$1 / $2 yêu cầu luồng',
      'pt-BR': '$1 / $2 solicitações de fluxo',
      tr: '$1 / $2 akış isteği',
      th: '$1 / $2 คำขอแบบสตรีม'
    }
  ],
  [
    '^([\\d.]+)s$',
    {
      fr: '$1 s',
      ja: '$1 秒',
      ko: '$1초',
      de: '$1 Sek.',
      es: '$1 s',
      ru: '$1 с',
      vi: '$1 giây',
      'pt-BR': '$1 s',
      tr: '$1 sn',
      th: '$1 วินาที'
    }
  ],
  [
    '^about (.+?)–(.+) tok$',
    {
      fr: 'environ $1–$2 jetons',
      ja: '約 $1–$2 トークン',
      ko: '약 $1–$2 토큰',
      de: 'etwa $1–$2 Tokens',
      es: 'unos $1–$2 tokens',
      ru: 'около $1–$2 токенов',
      vi: 'khoảng $1–$2 token',
      'pt-BR': 'cerca de $1–$2 tokens',
      tr: 'yaklaşık $1–$2 belirteç',
      th: 'ประมาณ $1–$2 โทเค็น'
    }
  ],
  [
    '^(\\d+) files scanned, (\\d+) records, (\\d+) unmatched, (\\d+) oversized$',
    {
      fr: '$1 fichiers analysés, $2 relevés reconnus, $3 lignes non reconnues, $4 lignes trop longues',
      ja: '$1 ファイルをスキャン、$2 件を認識、$3 行を未認識、$4 行が長すぎます',
      ko: '파일 $1개 스캔, 기록 $2건 인식, 미인식 줄 $3개, 너무 긴 줄 $4개',
      de: '$1 Dateien geprüft, $2 Einträge erkannt, $3 Zeilen nicht erkannt, $4 Zeilen zu lang',
      es: '$1 archivos analizados, $2 registros reconocidos, $3 líneas no reconocidas, $4 líneas demasiado largas',
      ru: 'Файлов проверено: $1, записей распознано: $2, нераспознанных строк: $3, слишком длинных строк: $4',
      vi: 'Đã quét $1 tệp, nhận diện $2 bản ghi, $3 dòng chưa nhận diện, $4 dòng quá dài',
      'pt-BR': '$1 arquivos analisados, $2 registros reconhecidos, $3 linhas não reconhecidas, $4 linhas muito longas',
      tr: '$1 dosya tarandı, $2 kayıt tanındı, $3 satır tanınmadı, $4 satır çok uzun',
      th: 'สแกนแล้ว $1 ไฟล์ รับรู้ $2 บันทึก ไม่รู้จัก $3 บรรทัด บรรทัดยาวเกินไป $4 บรรทัด'
    }
  ],
  [
    '^(\\d+) files scanned, (\\d+) records, (\\d+) unmatched, (\\d+) oversized, log truncated$',
    {
      fr: '$1 fichiers analysés, $2 relevés reconnus, $3 lignes non reconnues, $4 lignes trop longues, journal tronqué',
      ja: '$1 ファイルをスキャン、$2 件を認識、$3 行を未認識、$4 行が長すぎます（ログは途中で切れています）',
      ko: '파일 $1개 스캔, 기록 $2건 인식, 미인식 줄 $3개, 너무 긴 줄 $4개, 로그 잘림',
      de: '$1 Dateien geprüft, $2 Einträge erkannt, $3 Zeilen nicht erkannt, $4 Zeilen zu lang, Protokoll gekürzt',
      es: '$1 archivos analizados, $2 registros reconocidos, $3 líneas no reconocidas, $4 líneas demasiado largas, registro truncado',
      ru: 'Файлов проверено: $1, записей распознано: $2, нераспознанных строк: $3, слишком длинных строк: $4, журнал обрезан',
      vi: 'Đã quét $1 tệp, nhận diện $2 bản ghi, $3 dòng chưa nhận diện, $4 dòng quá dài, nhật ký đã bị cắt',
      'pt-BR': '$1 arquivos analisados, $2 registros reconhecidos, $3 linhas não reconhecidas, $4 linhas muito longas, registro truncado',
      tr: '$1 dosya tarandı, $2 kayıt tanındı, $3 satır tanınmadı, $4 satır çok uzun, günlük kesildi',
      th: 'สแกนแล้ว $1 ไฟล์ รับรู้ $2 บันทึก ไม่รู้จัก $3 บรรทัด บรรทัดยาวเกินไป $4 บรรทัด บันทึกถูกตัดทิ้ง'
    }
  ]
];

const reportLanguages = ['fr', 'ja', 'ko', 'de', 'es', 'ru', 'vi', 'pt-BR', 'tr', 'th'];

const reportPatternRows = [
  ['^# Background Safety Check Report$', [
    '# Rapport de contrôle de sécurité en arrière-plan',
    '# バックグラウンド安全チェックレポート',
    '# 백그라운드 안전 검사 보고서',
    '# Bericht zur Sicherheitsprüfung im Hintergrund',
    '# Informe de comprobación de seguridad en segundo plano',
    '# Отчёт о фоновой проверке безопасности',
    '# Báo cáo kiểm tra an toàn chạy nền',
    '# Relatório de verificação de segurança em segundo plano',
    '# Arka plan güvenlik denetimi raporu',
    '# รายงานการตรวจสอบความปลอดภัยเบื้องหลัง'
  ]],
  ['^- Generated: (.+)$', [
    '- Généré : $1',
    '- 生成日時：$1',
    '- 생성 시간: $1',
    '- Erstellt: $1',
    '- Generado: $1',
    '- Создано: $1',
    '- Tạo lúc: $1',
    '- Gerado em: $1',
    '- Oluşturulma: $1',
    '- สร้างเมื่อ: $1'
  ]],
  ['^- Status: normal$', [
    '- Statut : normal',
    '- 状態：正常',
    '- 상태: 정상',
    '- Status: normal',
    '- Estado: normal',
    '- Состояние: норма',
    '- Trạng thái: bình thường',
    '- Status: normal',
    '- Durum: normal',
    '- สถานะ: ปกติ'
  ]],
  ['^- Status: no records$', [
    '- Statut : aucun relevé',
    '- 状態：記録なし',
    '- 상태: 기록 없음',
    '- Status: keine Einträge',
    '- Estado: sin registros',
    '- Состояние: записей нет',
    '- Trạng thái: không có bản ghi',
    '- Status: nenhum registro',
    '- Durum: kayıt yok',
    '- สถานะ: ไม่มีบันทึก'
  ]],
  ['^- Status: no events$', [
    '- Statut : aucun événement',
    '- 状態：イベントなし',
    '- 상태: 이벤트 없음',
    '- Status: keine Ereignisse',
    '- Estado: sin eventos',
    '- Состояние: событий нет',
    '- Trạng thái: không có sự kiện',
    '- Status: nenhum evento',
    '- Durum: olay yok',
    '- สถานะ: ไม่มีเหตุการณ์'
  ]],
  ['^- Status: log is empty$', [
    '- Statut : journal vide',
    '- 状態：ログは空です',
    '- 상태: 로그가 비어 있음',
    '- Status: Protokoll ist leer',
    '- Estado: el registro está vacío',
    '- Состояние: журнал пуст',
    '- Trạng thái: nhật ký trống',
    '- Status: registro vazio',
    '- Durum: günlük boş',
    '- สถานะ: บันทึกว่าง'
  ]],
  ['^- Status: logs not found$', [
    '- Statut : journaux introuvables',
    '- 状態：ログが見つかりません',
    '- 상태: 로그를 찾을 수 없습니다',
    '- Status: Protokolle nicht gefunden',
    '- Estado: registros no encontrados',
    '- Состояние: журналы не найдены',
    '- Trạng thái: không tìm thấy nhật ký',
    '- Status: registros não encontrados',
    '- Durum: günlükler bulunamadı',
    '- สถานะ: ไม่พบบันทึก'
  ]],
  ['^- Status: unavailable$', [
    '- Statut : indisponible',
    '- 状態：利用できません',
    '- 상태: 사용할 수 없음',
    '- Status: nicht verfügbar',
    '- Estado: no disponible',
    '- Состояние: недоступно',
    '- Trạng thái: không khả dụng',
    '- Status: indisponível',
    '- Durum: kullanılamıyor',
    '- สถานะ: ใช้งานไม่ได้'
  ]],
  ['^- Status: turned off$', [
    '- Statut : désactivé',
    '- 状態：オフ',
    '- 상태: 꺼짐',
    '- Status: ausgeschaltet',
    '- Estado: desactivado',
    '- Состояние: выключено',
    '- Trạng thái: đã tắt',
    '- Status: desativado',
    '- Durum: kapalı',
    '- สถานะ: ปิดอยู่'
  ]],
  ['^- Status: read error$', [
    '- Statut : erreur de lecture',
    '- 状態：読み取りエラー',
    '- 상태: 읽기 오류',
    '- Status: Lesefehler',
    '- Estado: error de lectura',
    '- Состояние: ошибка чтения',
    '- Trạng thái: lỗi đọc',
    '- Status: erro de leitura',
    '- Durum: okuma hatası',
    '- สถานะ: อ่านข้อมูลผิดพลาด'
  ]],
  ['^- Status: unknown$', [
    '- Statut : inconnu',
    '- 状態：不明',
    '- 상태: 알 수 없음',
    '- Status: unbekannt',
    '- Estado: desconocido',
    '- Состояние: неизвестно',
    '- Trạng thái: không rõ',
    '- Status: desconhecido',
    '- Durum: bilinmiyor',
    '- สถานะ: ไม่ทราบ'
  ]],
  ['^- Routine checks \\(last (\\d+) hours\\): (\\d+) / ([\\d,]+) \\((\\d+(?:\\.\\d+)?)%\\)$', [
    '- Contrôles courants (dernières $1 heures) : $2 / $3 ($4 %)',
    '- 通常チェック（直近 $1 時間）：$2 / $3（$4%）',
    '- 일반 검사(최근 $1시간): $2 / $3 ($4%)',
    '- Regelmäßige Prüfungen (letzte $1 Stunden): $2 / $3 ($4 %)',
    '- Comprobaciones rutinarias (últimas $1 horas): $2 / $3 ($4 %)',
    '- Обычные проверки (за $1 ч): $2 / $3 ($4 %)',
    '- Kiểm tra thường (trong $1 giờ qua): $2 / $3 ($4%)',
    '- Verificações rotineiras (últimas $1 horas): $2 / $3 ($4%)',
    '- Rutin denetimler (son $1 saat): $2 / $3 (%$4)',
    '- การตรวจสอบทั่วไป ($1 ชั่วโมงล่าสุด): $2 / $3 ($4%)'
  ]],
  ['^- Heavy reviews: (\\d+), (.+), (.+)$', [
    '- Revues approfondies : $1, $2, $3',
    '- 詳細レビュー：$1 件、$2、$3',
    '- 심층 검토: $1회, $2, $3',
    '- Tiefenprüfungen: $1, $2, $3',
    '- Revisiones profundas: $1, $2, $3',
    '- Глубокие проверки: $1, $2, $3',
    '- Rà soát chuyên sâu: $1, $2, $3',
    '- Revisões detalhadas: $1, $2, $3',
    '- Ayrıntılı incelemeler: $1, $2, $3',
    '- การทบทวนเชิงลึก: $1, $2, $3'
  ]],
  ['^- Hidden background requests: (.+) \\((\\d+) / (\\d+)\\)$', [
    '- Requêtes en arrière-plan masquées : $1 ($2 / $3)',
    '- 非表示のバックグラウンドリクエスト：$1（$2 / $3）',
    '- 숨겨진 백그라운드 요청: $1 ($2 / $3)',
    '- Verborgene Hintergrundanfragen: $1 ($2 / $3)',
    '- Solicitudes ocultas en segundo plano: $1 ($2 / $3)',
    '- Скрытые фоновые запросы: $1 ($2 / $3)',
    '- Yêu cầu nền ẩn: $1 ($2 / $3)',
    '- Solicitações ocultas em segundo plano: $1 ($2 / $3)',
    '- Gizli arka plan istekleri: $1 ($2 / $3)',
    '- คำขอเบื้องหลังที่ซ่อนอยู่: $1 ($2 / $3)'
  ]],
  ['^- Waiting time: ([\\d.]+) seconds, estimated ([^ ]+)-([^ ]+) tok$', [
    '- Temps d’attente : $1 secondes, estimation $2–$3 jetons',
    '- 待ち時間：$1 秒、推定消費 $2–$3 トークン',
    '- 대기 시간: $1초, 예상 사용량 $2–$3 토큰',
    '- Wartezeit: $1 Sekunden, geschätzter Verbrauch $2–$3 Tokens',
    '- Tiempo de espera: $1 segundos, consumo estimado $2–$3 tokens',
    '- Время ожидания: $1 с, оценочный расход $2–$3 токенов',
    '- Thời gian chờ: $1 giây, mức tiêu hao ước tính $2–$3 token',
    '- Tempo de espera: $1 segundos, consumo estimado $2–$3 tokens',
    '- Bekleme süresi: $1 saniye, tahmini tüketim $2–$3 belirteç',
    '- เวลาที่รอ: $1 วินาที การใช้โดยประมาณ $2–$3 โทเค็น'
  ]],
  ['^## Risk$', [
    '## Risque',
    '## リスク',
    '## 위험',
    '## Risiko',
    '## Riesgo',
    '## Риск',
    '## Rủi ro',
    '## Risco',
    '## Risk',
    '## ความเสี่ยง'
  ]],
  ['^Suggested actions:$', [
    'Actions suggérées :',
    '推奨する対応：',
    '권장 조치:',
    'Empfohlene Schritte:',
    'Acciones sugeridas:',
    'Рекомендуемые действия:',
    'Cách xử lý gợi ý:',
    'Ações sugeridas:',
    'Önerilen adımlar:',
    'สิ่งที่แนะนำให้ทำ:'
  ]],
  ['^## Main triggers$', [
    '## Principaux déclencheurs',
    '## 主な発動理由',
    '## 주요 실행 사유',
    '## Häufigste Auslöser',
    '## Principales motivos',
    '## Основные причины',
    '## Nguyên nhân chính',
    '## Principais motivos',
    '## Başlıca tetikleyiciler',
    '## สาเหตุหลัก'
  ]],
  ['^## Log sources$', [
    '## Sources des journaux',
    '## ログソース',
    '## 로그 출처',
    '## Protokollquellen',
    '## Orígenes de registros',
    '## Источники журналов',
    '## Nguồn nhật ký',
    '## Origens dos registros',
    '## Günlük kaynakları',
    '## แหล่งที่มาของบันทึก'
  ]],
  ['^- Files scanned: (\\d+); recognized lines: (\\d+); unmatched lines: (\\d+)$', [
    '- Fichiers analysés : $1 ; lignes reconnues : $2 ; lignes non reconnues : $3',
    '- スキャンしたファイル：$1、認識した記録：$2、未認識の行：$3',
    '- 스캔한 파일: $1, 인식된 기록: $2, 미인식 줄: $3',
    '- Geprüfte Dateien: $1; erkannte Einträge: $2; nicht erkannte Zeilen: $3',
    '- Archivos analizados: $1; registros reconocidos: $2; líneas no reconocidas: $3',
    '- Проверено файлов: $1; распознано записей: $2; нераспознанных строк: $3',
    '- Số tệp đã quét: $1; bản ghi nhận diện: $2; dòng chưa nhận diện: $3',
    '- Arquivos analisados: $1; registros reconhecidos: $2; linhas não reconhecidas: $3',
    '- Taranan dosyalar: $1; tanınan kayıtlar: $2; tanınmayan satırlar: $3',
    '- ไฟล์ที่สแกนแล้ว: $1 บันทึกที่ตรวจพบ: $2 บรรทัดที่ไม่รู้จัก: $3'
  ]],
  ['^- Oversized lines skipped: (\\d+); log truncations survived: (\\d+); statistics incomplete: yes$', [
    '- Lignes trop longues ignorées : $1 ; journaux effacés puis conservés : $2 ; statistiques incomplètes : oui',
    '- スキップした長すぎる行：$1、ログ消去後の保持：$2 回、統計は不完全：はい',
    '- 건너뛴 긴 줄: $1, 로그 지워진 뒤 보존: $2회, 통계 불완전: 예',
    '- Übersprungene zu lange Zeilen: $1; nach Protokoll-Löschung aufbewahrt: $2; Statistik unvollständig: ja',
    '- Líneas demasiado largas omitidas: $1; conservado tras borrar registros: $2; estadísticas incompletas: sí',
    '- Пропущено слишком длинных строк: $1; сохранено после очистки журналов: $2; статистика неполная: да',
    '- Bỏ qua dòng quá dài: $1; lưu lại sau khi xóa nhật ký: $2 lần; thống kê chưa đầy đủ: có',
    '- Linhas muito longas ignoradas: $1; preservado após limpar registros: $2 vezes; estatísticas incompletas: sim',
    '- Atlanan çok uzun satırlar: $1; günlükler temizlendikten sonra korunan: $2; istatistikler eksik: evet',
    '- บรรทัดยาวเกินไปที่ข้าม: $1; ข้อมูลที่เก็บไว้หลังบันทึกล้าง: $2 ครั้ง; สถิติไม่ครบถ้วน: ใช่'
  ]],
  ['^- Oversized lines skipped: (\\d+); log truncations survived: (\\d+); statistics incomplete: no$', [
    '- Lignes trop longues ignorées : $1 ; journaux effacés puis conservés : $2 ; statistiques incomplètes : non',
    '- スキップした長すぎる行：$1、ログ消去後の保持：$2 回、統計は不完全：いいえ',
    '- 건너뛴 긴 줄: $1, 로그 지워진 뒤 보존: $2회, 통계 불완전: 아니요',
    '- Übersprungene zu lange Zeilen: $1; nach Protokoll-Löschung aufbewahrt: $2; Statistik unvollständig: nein',
    '- Líneas demasiado largas omitidas: $1; conservado tras borrar registros: $2; estadísticas incompletas: no',
    '- Пропущено слишком длинных строк: $1; сохранено после очистки журналов: $2; статистика неполная: нет',
    '- Bỏ qua dòng quá dài: $1; lưu lại sau khi xóa nhật ký: $2 lần; thống kê chưa đầy đủ: không',
    '- Linhas muito longas ignoradas: $1; preservado após limpar registros: $2 vezes; estatísticas incompletas: não',
    '- Atlanan çok uzun satırlar: $1; günlükler temizlendikten sonra korunan: $2; istatistikler eksik: hayır',
    '- บรรทัดยาวเกินไปที่ข้าม: $1; ข้อมูลที่เก็บไว้หลังบันทึกล้าง: $2 ครั้ง; สถิติไม่ครบถ้วน: ไม่ใช่'
  ]]
];

const reportPatterns = reportPatternRows.map(([pattern, values]) => [
  pattern,
  Object.fromEntries(reportLanguages.map((language, index) => [language, values[index]]))
]);

export function safetyMonitorPatterns(language) {
  return [...dynamicPatterns, ...reportPatterns].map(([pattern, templates]) => [pattern, templates[language], '']);
}
