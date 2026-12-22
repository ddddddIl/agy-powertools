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
