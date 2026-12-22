// A form for the Windows driver's tests: WinForms controls in one window, WPF ones in another.
// It prints what it was told, so a test knows what really reached the app.
using System;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("Fry Form")]

class Plate : Control {
  int clicks;
  public Plate() { AccessibleName = "Plate"; AccessibleRole = AccessibleRole.Graphic; Size = new Size(120, 24); BackColor = Color.SteelBlue; }
  protected override void OnMouseDown(MouseEventArgs e) { Out.Line("plate: " + ++clicks + (e.Button == MouseButtons.Right ? " right" : "")); }
  protected override AccessibleObject CreateAccessibilityInstance() { return new Seen(this); }
  class Seen : ControlAccessibleObject { public Seen(Control c) : base(c) { } public override AccessibleRole Role { get { return AccessibleRole.Graphic; } } }
}

static class Out {
  static readonly Stream s = Console.OpenStandardOutput();
  public static void Line(string text) { var b = Encoding.UTF8.GetBytes(text + "\n"); lock (s) { s.Write(b, 0, b.Length); s.Flush(); } }
}

class Form1 : Form {
  readonly TextBox name = new TextBox(), phone = new TextBox(), password = new TextBox { UseSystemPasswordChar = true }, notes = new TextBox { Multiline = true, Height = 60, AcceptsReturn = true, AccessibleName = "Notes" };
  readonly CheckBox agree = new CheckBox { Text = "I agree" };
  readonly ComboBox size = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList };
  readonly TrackBar volume = new TrackBar { Maximum = 100, Value = 20, AccessibleName = "Volume", Height = 32 };
  readonly ListBox items = new ListBox { Height = 100, AccessibleName = "Items" };
  readonly Label sent = new Label { Text = "Not sent", AutoSize = true };
  readonly FlowLayoutPanel all = new FlowLayoutPanel { Dock = DockStyle.Fill, FlowDirection = FlowDirection.TopDown, WrapContents = false, Padding = new Padding(8) };

  void Row(string label, Control c) {
    var row = new FlowLayoutPanel { AutoSize = true, Margin = new Padding(0) };
    row.Controls.Add(new Label { Text = label, Width = 80 });
    c.Width = 200;
    row.Controls.Add(c);
    all.Controls.Add(row);
  }

  Button Push(string text, Action f) { var b = new Button { Text = text }; b.Click += delegate { f(); }; return b; }

  public Form1() {
    Text = "Fry form";
    StartPosition = FormStartPosition.Manual;
    Location = new Point(20, 20);
    ClientSize = new Size(420, 610);
    var menu = new MenuStrip();
    var file = new ToolStripMenuItem("File");
    var hello = new ToolStripMenuItem("Say Hello") { ShortcutKeys = Keys.Control | Keys.H };
    hello.Click += delegate { Out.Line("hello"); };
    file.DropDownItems.Add(hello);
    menu.Items.Add(file);
    Row("Name:", name);
    Row("Phone:", phone);
    Row("Password:", password);
    all.Controls.Add(agree);
    size.Items.AddRange(new object[] { "Small", "Medium", "Large" });
    size.SelectedIndex = 0;
    Row("Size:", size);
    Row("Volume:", volume);
    notes.Width = 280;
    all.Controls.Add(notes);
    items.Width = 280;
    items.Items.AddRange(Enumerable.Range(1, 500).Select(i => (object)("Item " + i)).ToArray());
    all.Controls.Add(items);
    var buttons = new FlowLayoutPanel { AutoSize = true, WrapContents = false };
    buttons.Controls.Add(Push("Send", delegate {
      sent.Text = "Sent: " + name.Text + " agree=" + (agree.Checked ? "true" : "false") + " size=" + size.Text + " volume=" + volume.Value + " notes=" + notes.Text.Replace("\r\n", "\n").Length;
      Out.Line(sent.Text);
    }));
    buttons.Controls.Add(Push("Ask me", delegate {
      Out.Line("asked");
      Out.Line("answer: " + (MessageBox.Show(this, "Keep the changes?", "Fry asks", MessageBoxButtons.YesNo) == DialogResult.Yes ? "keep" : "throw away"));
    }));
    buttons.Controls.Add(Push("Rebuild", delegate {
      var first = new Label { Text = "A new first line", AutoSize = true };
      all.Controls.Add(first);
      all.Controls.SetChildIndex(first, 0);
      Out.Line("rebuilt");
    }));
    buttons.Controls.Add(new Plate());
    all.Controls.Add(buttons);
    all.Controls.Add(sent);
    var tabs = new TabControl { Width = 280, Height = 50 };
    tabs.TabPages.Add("General");
    tabs.TabPages.Add("Advanced");
    tabs.SelectedIndexChanged += delegate { Out.Line("tab: " + tabs.SelectedTab.Text); };
    all.Controls.Add(tabs);
    Controls.Add(all);
    Controls.Add(menu);
    MainMenuStrip = menu;
    name.TextChanged += delegate { Out.Line("changed: " + name.Text); };
    agree.CheckedChanged += delegate { Out.Line("agree: " + agree.Checked); };
    items.SelectedIndexChanged += delegate { Out.Line("row: " + (items.SelectedIndex + 1)); };
  }
}

static class Program {
  static void Wpf() {
    var city = new System.Windows.Controls.TextBox { Width = 160 };
    var fast = new System.Windows.Controls.CheckBox { Content = "Fast delivery" };
    var save = new System.Windows.Controls.Button { Content = "Save" };
    var note = new System.Windows.Controls.TextBlock { Text = "Nothing saved" };
    string heard = "";
    city.TextChanged += delegate { heard = city.Text; };
    save.Click += delegate { note.Text = "Saved: " + heard + " fast=" + (fast.IsChecked == true ? "true" : "false"); Out.Line(note.Text); };
    var stack = new System.Windows.Controls.StackPanel();
    foreach (System.Windows.UIElement e in new System.Windows.UIElement[] { new System.Windows.Controls.TextBlock { Text = "City" }, city, fast, save, note }) stack.Children.Add(e);
    var w = new System.Windows.Window { Title = "Fry WPF form", Left = 480, Top = 60, Width = 260, Height = 220, Content = stack, ShowActivated = false };
    w.Loaded += delegate { Out.Line("wpf ready"); };
    w.Show();
    System.Windows.Threading.Dispatcher.Run();
  }

  [STAThread]
  static void Main() {
    var t = new Thread(Wpf);
    t.SetApartmentState(ApartmentState.STA);
    t.IsBackground = true;
    t.Start();
    Application.EnableVisualStyles();
    var f = new Form1();
    f.Shown += delegate { f.Activate(); Out.Line("ready"); };
    Application.Run(f);
  }
}
